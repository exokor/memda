'use strict';
const S = require('../state');
const popenStore = require('../parts/01-open-store');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const AT = '2026-11-20T00:00:00.000Z';
const REFUSAL = 'server_tool_unsupported: this route cannot run Anthropic server tools (web_search)';
const POLICY_AT = '2026-11-29T00:00:00.000Z';
const ECONOMY_MODEL = 'deepseek-v4';
const STRONG_MODEL = 'claude-opus-4-5';



// @test-inputs: ../../../lib/program/lane-outcome.js ../../../lib/migrations/v78-program-lane-outcomes.js ../../../lib/program/program-ops.js ../../../lib/program/lane-close.js ../../../lib/program/store-read.js ../../../lib/storage/program-store.js ../../../lib/storage/program-criteria-store.js ../../../lib/landing/queue.js ../../../lib/landing/git.js ../../../lib/transcript-source.js ../../../bin/lane-outcomes-backfill.js ../../../bin/lead-scorecard.js ../../../lib/program/report.js ../../../lib/program/program-close.js ../../../lib/program/watchdog.js ../../../lib/program/watchdog-lane-steps.js ../../../lib/program/lane-create.js ../../../lib/migrations/v89-lane-outcome-policy-columns.js ../../../lib/migrations/v86-lane-final-reviews.js ../../../lib/storage/lane-review-store.js ../../../lib/program/lane-marker.js ../../../lib/lane-review/constants.js

// The LANE OUTCOME LEDGER.
//
//   Each end path writes exactly one `program_lane_outcomes` row; a second end of the same lane
//          still leaves one (the row upserts on `ticket_id`)
//   The `labelFor` table covers every branch — delivered / not_delivered / unmeasured,
//          including completed-with-0-landed → unmeasured and dropped-as-superseded → unmeasured
//   The backfill over a fixture DB of the same shapes reproduces the label counts for the
//          fixture (its dry run prints exactly what its write stores)
//   Structured records only: the refusal text inside a READ FILE yields no failure code, one
//          inside a `tool_result` error yields `tool_unsupported:WebSearch`
//   `bin/lead-scorecard.js`'s lane table reads `program_lane_outcomes` (and falls back to
//          `program_lanes` on a store the backfill has not reached)
//
// Tier: unit. In-memory better-sqlite3 through the real `lib/storage/program-store.js`, `node:sqlite`
// for the scorecard's own reader, and tmpdir fixtures. No port, no child process: the backfill's CLI is
// driven through `main(argv)` IN PROCESS (capturing what it prints), so this file spawns nothing.
// Invented ids, sessions and model names only; the live `~/.memda/data` store is never opened.





{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.test = __split_t.test; }
{ const __split_t = require('node:sqlite'); S.DatabaseSync = __split_t.DatabaseSync; }



{ const __split_t = require('../../../lib/program/lane-outcome'); S.NEEDS = __split_t.NEEDS; S.FAILURE_CODES = __split_t.FAILURE_CODES; S.LONG_CONTEXT_TOKENS = __split_t.LONG_CONTEXT_TOKENS; S.DROP_CAUSES = __split_t.DROP_CAUSES; S.labelFor = __split_t.labelFor; S.recordLaneOutcome = __split_t.recordLaneOutcome; S.buildLaneOutcomeRow = __split_t.buildLaneOutcomeRow; S.refreshUnsettledLaneOutcomes = __split_t.refreshUnsettledLaneOutcomes; S.failureCodesOfText = __split_t.failureCodesOfText; S.extractTranscriptSignals = __split_t.extractTranscriptSignals; S.normalizeFailureCodes = __split_t.normalizeFailureCodes; S.isFailureCode = __split_t.isFailureCode; S.normalizeDropCause = __split_t.normalizeDropCause; }
{ const __split_t = require('../../../lib/program/lane-create-args'); S.LANE_CREATE_NEEDS = __split_t.NEEDS; }
{ const __split_t = require('../../../lib/program/lane-close'); S.recordLaneCloseOutcome = __split_t.recordLaneCloseOutcome; }
{ const __split_t = require('../../../lib/program/program-ops'); S.startProgram = __split_t.startProgram; S.laneEnd = __split_t.laneEnd; S.releaseLane = __split_t.releaseLane; }
{ const __split_t = require('../../../lib/program/store-read'); S.getLane = __split_t.getLane; }
{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
S.backfill = require('../../../bin/lane-outcomes-backfill.js');
S.scorecard = require('../../../bin/lead-scorecard.js');
{ const __split_t = require('../../../lib/migrations/v89-lane-outcome-policy-columns'); S.ensureLaneOutcomePolicyColumnsSchema = __split_t.ensureLaneOutcomePolicyColumnsSchema; S.LANE_OUTCOME_POLICY_ALTERS = __split_t.LANE_OUTCOME_POLICY_ALTERS; S.columnNameOf = __split_t.columnNameOf; }
{ const __split_t = require('../../../lib/migrations/v78-program-lane-outcomes'); S.ensureProgramLaneOutcomesSchema = __split_t.ensureProgramLaneOutcomesSchema; }
{ const __split_t = require('../../../lib/storage/lane-review-store'); S.createLaneReviewStore = __split_t.createLaneReviewStore; }
{ const __split_t = require('../../../lib/program/lane-marker'); S.MARKER_FILENAME = __split_t.MARKER_FILENAME; }

S.OPEN_DBS = [];
S.test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});

// The lane-end evidence gate is a different subject; these tests end lanes without landing
// evidence, exactly as tests/program-ops-lane-close.test.js does (set in before(), restore in after()).
S.savedGate = undefined;
S.test.before(() => {
  S.savedGate = process.env.CTM_PROGRAM_LANE_END_GATE;
  process.env.CTM_PROGRAM_LANE_END_GATE = '0';
});
S.test.after(() => {
  if (S.savedGate === undefined) delete process.env.CTM_PROGRAM_LANE_END_GATE;
  else process.env.CTM_PROGRAM_LANE_END_GATE = S.savedGate;
});


S.TL_STAFFING = Object.freeze({ v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-default', effort: 'high' } }, placement: { prefer_not: [] }, set_by: [] });

/* ------------------------------------------------------------------ *
 * The strict label — pure, no store
 * ------------------------------------------------------------------ */

S.describe('labelFor covers every branch', () => {
  const cases = [
    ['completed + landed + no unmet criterion → delivered',
      { ended: { outcome: 'completed' }, landed: 1, criteriaUnmet: 0, failureCodes: [], dropCause: null }, 'delivered'],
    ['completed + landed + an unmet criterion → unmeasured (never delivered on a claim the reports deny)',
      { ended: { outcome: 'completed' }, landed: 2, criteriaUnmet: 1, failureCodes: ['criteria_unmet'], dropCause: null }, 'unmeasured'],
    ['completed with 0 landed → unmeasured (the completed_no_landing case, 27% of box-a\'s lanes)',
      { ended: { outcome: 'completed' }, landed: 0, criteriaUnmet: 0, failureCodes: [], dropCause: null }, 'unmeasured'],
    ['dropped as superseded → unmeasured (an EM decision is never a model failure)',
      { ended: { outcome: 'dropped' }, landed: 0, criteriaUnmet: 0, failureCodes: [], dropCause: 'superseded' }, 'unmeasured'],
    ['dropped with drop_cause=model_failed → not_delivered',
      { ended: { outcome: 'dropped' }, landed: 0, criteriaUnmet: 0, failureCodes: [], dropCause: 'model_failed' }, 'not_delivered'],
    ['dropped with no drop_cause and no code → unmeasured',
      { ended: { outcome: 'dropped' }, landed: 0, criteriaUnmet: 0, failureCodes: [], dropCause: null }, 'unmeasured'],
    ['dropped (owner_cancelled) carrying a failure code → not_delivered (the code is the model-attributable half)',
      { ended: { outcome: 'dropped' }, landed: 1, criteriaUnmet: 0, failureCodes: ['api_error:500'], dropCause: 'owner_cancelled' }, 'not_delivered'],
    ['stopped with a failure code → not_delivered',
      { ended: { outcome: 'stopped' }, landed: 0, criteriaUnmet: 0, failureCodes: ['stalled'], dropCause: null }, 'not_delivered'],
    ['stopped with nothing → unmeasured',
      { ended: { outcome: 'stopped' }, landed: 1, criteriaUnmet: 0, failureCodes: [], dropCause: null }, 'unmeasured'],
    ['an open lane (no ended record) → unmeasured',
      { ended: null, landed: 3, criteriaUnmet: 0, failureCodes: [], dropCause: null }, 'unmeasured'],
    ['no facts at all → unmeasured (never a throw, never a default of delivered)',
      {}, 'unmeasured'],
    ['content="completed" + landed + a code that does not apply → delivered (codes only move a dropped/stopped lane)',
      { ended: { outcome: 'completed' }, landed: 1, criteriaUnmet: 0, failureCodes: ['tool_unsupported:WebSearch'], dropCause: null }, 'delivered'],
    ['a completed lane with an unknown outcome spelling → unmeasured',
      { ended: { outcome: 'Complete' }, landed: 1, criteriaUnmet: 0, failureCodes: [], dropCause: null }, 'unmeasured'],
    ['drop_cause outside DROP_CAUSES → unmeasured (an unknown cause is not model_failed)',
      { ended: { outcome: 'dropped' }, landed: 0, criteriaUnmet: 0, failureCodes: [], dropCause: 'whatever' }, 'unmeasured'],
    // SETTLEMENT (the `settled` column): a lane ends when its turn does, but its landing jobs usually
    // outlive it — so a job still queued/running means "no label yet", never a verdict on the model.
    ['landing still pending (a job queued/running) → unmeasured, whatever the other facts say',
      { ended: { outcome: 'completed' }, landed: 1, criteriaUnmet: 0, failureCodes: [], dropCause: null, landingPending: true }, 'unmeasured'],
    ['landing still pending on a dropped lane → unmeasured (settlement beats not_delivered)',
      { ended: { outcome: 'dropped' }, landed: 0, criteriaUnmet: 0, failureCodes: [], dropCause: 'model_failed', landingPending: true }, 'unmeasured'],
    ['landing still pending with a failure code already recorded → unmeasured (the job has not run yet)',
      { ended: { outcome: 'stopped' }, landed: 1, criteriaUnmet: 0, failureCodes: ['api_error:529'], dropCause: null, landingPending: true }, 'unmeasured'],
    ['an explicit landingPending:false is the same as an absent fact → delivered',
      { ended: { outcome: 'completed' }, landed: 1, criteriaUnmet: 0, failureCodes: [], dropCause: null, landingPending: false }, 'delivered'],
  ];
  for (const [name, facts, expected] of cases) {
    S.test(name, () => {
      assert.equal(S.labelFor(facts), expected);
    });
  }

  S.test('the closed vocabularies are exact', () => {
    assert.deepEqual([...S.NEEDS], ['web_research', 'long_context', 'multi_repo']);
    assert.equal(S.NEEDS, S.LANE_CREATE_NEEDS, 'ONE definition: this module re-exports the lane-create door\'s NEEDS');
    assert.deepEqual([...S.FAILURE_CODES], ['model_error', 'api_error', 'tool_unsupported', 'escalated',
      'stalled', 'criteria_unmet', 'landing_failed', 'launch_failed']);
    assert.deepEqual([...S.DROP_CAUSES], ['superseded', 'owner_cancelled', 'model_failed', 'blocked', 'other']);
    assert.equal(S.LONG_CONTEXT_TOKENS, 200000);
    // Only the two suffix-carrying codes take one, and an unknown name is refused rather than stored.
    assert.equal(S.isFailureCode('api_error:529'), true);
    assert.equal(S.isFailureCode('tool_unsupported:WebSearch'), true);
    assert.equal(S.isFailureCode('api_error'), true);
    assert.equal(S.isFailureCode('api_error:'), false);
    assert.equal(S.isFailureCode('made_up_code'), false);
    assert.equal(S.normalizeDropCause(' model_failed '), 'model_failed');
    assert.equal(S.normalizeDropCause('nonsense'), '');
    assert.deepEqual(S.normalizeFailureCodes(['api_error:500', 'api_error:500', 'nope']), ['api_error:500']);
  });
});

/* ------------------------------------------------------------------ *
 * Failure codes from STRUCTURED records only
 * ------------------------------------------------------------------ */

// The real refusal this route prints for a server tool.


S.describe('structured transcript records only — a file a lane READ is not evidence', () => {
  S.test('failureCodesOfText recognises the three failure signals and invents nothing for other text', () => {
    assert.deepEqual(S.failureCodesOfText(REFUSAL), ['tool_unsupported:WebSearch']);
    assert.deepEqual(S.failureCodesOfText('API Error: 529 Overloaded'), ['api_error:529']);
    assert.deepEqual(S.failureCodesOfText("There's an issue with the selected model (model-alpha)"), ['model_error']);
    assert.deepEqual(S.failureCodesOfText('a plain sentence mentioning an unsupported tool'), []);
    assert.deepEqual(S.failureCodesOfText(''), []);
  });

  S.test('the same text inside a READ FILE (a non-error tool_result) yields no code', () => {
    const records = [
      // The lane read lib/model-proxy/chat-request-translators.js, which CONTAINS the refusal string.
      { type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'lib/model-proxy/chat-request-translators.js' } },
      ] } },
      { type: 'user', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu_1', content: `1234: throw new Error('${REFUSAL}');` },
      ] } },
    ];
    const signals = S.extractTranscriptSignals(records);
    assert.deepEqual(signals.failureCodes, [], 'a read file is never a failure code');
  });

  S.test('the same text inside a tool_result flagged as an error yields tool_unsupported:WebSearch', () => {
    const records = [
      { type: 'user', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu_2', is_error: true, content: [{ type: 'text', text: REFUSAL }] },
      ] } },
    ];
    assert.deepEqual(S.extractTranscriptSignals(records).failureCodes, ['tool_unsupported:WebSearch']);
  });

  S.test('a codex tool-OUTPUT record and a system api_error record are both structural', () => {
    const codex = S.extractTranscriptSignals([
      { type: 'event', payload: { type: 'custom_tool_call_output', output: { content: REFUSAL } } },
    ]);
    assert.deepEqual(codex.failureCodes, ['tool_unsupported:WebSearch']);
    const sys = S.extractTranscriptSignals([
      { type: 'system', subtype: 'api_error', error: 'API Error: 500 Internal Server Error' },
    ]);
    assert.deepEqual(sys.failureCodes, ['api_error:500']);
    // A `system` record WITHOUT an error field is not evidence either.
    assert.deepEqual(S.extractTranscriptSignals([{ type: 'system', subtype: 'init' }]).failureCodes, []);
  });

  S.test('observed needs: web_research from a WebSearch call, long_context past 200k tokens', () => {
    const signals = S.extractTranscriptSignals([
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'x' } }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 199999 } } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 90000, cache_read_input_tokens: 90000, cache_creation_input_tokens: 30000 } } },
    ]);
    assert.deepEqual(signals.needs, ['web_research', 'long_context']);
    assert.equal(signals.maxContext, 210000);
    assert.equal(signals.tokens, 210000);
    // At exactly the bound the need is NOT observed ("exceeds 200 000").
    const atBound = S.extractTranscriptSignals([
      { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 200000 } } },
    ]);
    assert.deepEqual(atBound.needs, []);
  });
});

S.describe('the end paths write exactly one ledger row', () => {
  S.test('lane_end writes one row, labelled from the facts CTM already owns', async () => {
    const w = await popenStore.world();
    const lane = popenStore.addLane(w, { slug: 'lane-end' });
    // A landed job for this lane's session (the strict label's landed>0 half), injected as the reader
    // `program-ops.js` forwards — the same shape lib/program/lane-outcome.js#defaultLandingFacts answers.
    const deps = { ...w.deps, readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) };

    const result = await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed', reason: 'landed 1a2b3c4d' }, deps);

    assert.equal(result.ok, true);
    const rows = popenStore.outcomeRows(w.db);
    assert.equal(rows.length, 1, 'exactly one row for one ended lane');
    assert.equal(rows[0].ticket_id, lane.ticket_id);
    assert.equal(rows[0].label, 'delivered');
    assert.equal(rows[0].role, 'tl');
    assert.equal(rows[0].model, 'model-alpha');
    assert.equal(rows[0].lane_class, 'mechanical');
    assert.equal(rows[0].harness, 'claude-code');
    assert.equal(rows[0].machine_id, '');
    assert.deepEqual(JSON.parse(rows[0].counts_json), {
      landed: 1, landing_failed: 0, landing_canceled: 0, landing_pending: 0, criteria_met: 0, criteria_unmet: 0, tokens: null, max_context: 0,
      nature_signals: { v: 1, matcher: 0, comparator: 0, timer_retry: 0, error_code: 0, files: 0, read: 'no_worktree' },
      cost: { v: 1, lead: null, workers: null, review: null, takeover: null, other: null, source: 'usage_ledger', read: 'no_usage_db' },
    });
    assert.equal(rows[0].settled, 1, 'the injected reader reports no queued job, so the row is settled');
    assert.equal(rows[0].ended_at, AT);
    assert.equal(rows[0].computed_at, AT);
  });

  S.test('ending the same lane twice (a retry, a second door) still leaves exactly ONE row', async () => {
    const w = await popenStore.world();
    const lane = popenStore.addLane(w, { slug: 'lane-twice' });
    const deps = { ...w.deps, readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) };
    await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, deps);
    await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'stopped', reason: 'changed my mind' }, deps);
    const rows = popenStore.outcomeRows(w.db);
    assert.equal(rows.length, 1, 'the row upserts on ticket_id');
    assert.equal(rows[0].label, 'unmeasured', 'the row holds the LATEST end (a stop with nothing model-attributable)');
    assert.equal(JSON.parse(rows[0].failure_codes).length, 0);
  });

  S.test('lane_release writes one row too, and an EM release stays unmeasured', async () => {
    const w = await popenStore.world();
    const lane = popenStore.addLane(w, { slug: 'lane-release' });
    await S.releaseLane({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, reason: 'not needed' }, w.deps);
    const rows = popenStore.outcomeRows(w.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].label, 'unmeasured');
    assert.equal(JSON.parse(rows[0].failure_codes).length, 0, 'a release invents no failure code');
  });

  S.test('the lane-close writer records the row when (and only when) its caller holds a handle', async () => {
    const w = await popenStore.world();
    const created = popenStore.addLane(w, { slug: 'lane-close-only', ctmSessionId: 'sess-tl-close' });
    const lane = S.getLane(w.db, created.ticket_id); // the camelCase row this writer reads
    const ended = { at: AT, by: 'ctm', outcome: 'stopped', reason: 'watchdog' };
    // No handle: the store-free callers (the watchdog's follow-through, older tests) write no row.
    await S.recordLaneCloseOutcome(w.store.mutate, lane, ended, { state: 'closed' }, AT);
    assert.equal(popenStore.outcomeRows(w.db).length, 0, 'a handle-less caller is unchanged');
    // With the caller's own bundle: one row.
    await S.recordLaneCloseOutcome(w.store.mutate, lane, ended, { state: 'closed' }, AT, { ...w.deps, readLanding: () => ({ landed: 0, failed: 0, canceled: 0 }) });
    const rows = popenStore.outcomeRows(w.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].label, 'unmeasured');
    assert.equal(rows[0].ended_at, AT);
  });

  S.test('drop_cause: an unknown value is refused before any write, a valid one rides the ended record', async () => {
    const w = await popenStore.world();
    const lane = popenStore.addLane(w, { slug: 'lane-drop-cause' });
    await assert.rejects(
      S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'dropped', dropCause: 'because' }, w.deps),
      (error) => error.code === 'drop_cause_required',
    );
    assert.equal(popenStore.outcomeRows(w.db).length, 0, 'a refused end writes nothing at all');
    assert.equal(S.getLane(w.db, lane.ticket_id).ended, null, 'no ended record either');

    await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'dropped', dropCause: 'model_failed' }, w.deps);
    const after = S.getLane(w.db, lane.ticket_id);
    assert.equal(after.ended.drop_cause, 'model_failed');
    const rows = popenStore.outcomeRows(w.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].label, 'not_delivered');
    assert.equal(rows[0].drop_cause, 'model_failed');
  });

  S.test('a drop_cause on a non-dropped outcome is validated but never recorded', async () => {
    const w = await popenStore.world();
    const lane = popenStore.addLane(w, { slug: 'lane-cause-completed' });
    const deps = { ...w.deps, readLanding: () => ({ landed: 1, failed: 0, canceled: 0 }) };
    await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed', dropCause: 'superseded' }, deps);
    assert.equal(S.getLane(w.db, lane.ticket_id).ended.drop_cause, undefined, 'adds drop_cause to a DROP');
    assert.equal(popenStore.outcomeRows(w.db)[0].label, 'delivered');
  });

  S.test('a worker failure_json becomes a closed failure code ("plus worker failure_json")', async () => {
    const w = await popenStore.world();
    const lane = popenStore.addLane(w, { slug: 'lane-worker-failure', ctmSessionId: 'sess-tl-worker' });
    w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, failure_json) VALUES (?, ?, ?)')
      .run('sess-worker-1', 'sess-tl-worker', JSON.stringify({ class: 'model_error', code: 'model_unavailable' }));
    await S.laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'stopped', reason: 'worker died' }, w.deps);
    const rows = popenStore.outcomeRows(w.db);
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0].failure_codes), ['model_error']);
    assert.equal(rows[0].label, 'not_delivered', 'the worker\'s failure is the lane\'s not_delivered');
  });

  S.test('the ledger row is never fatal: a write that fails is reported, and the end stands', async () => {
    const w = await popenStore.world();
    const lane = popenStore.addLane(w, { slug: 'lane-broken-write' });
    // A handle whose `prepare` throws on the ledger INSERT but works for every read.
    const realPrepare = w.db.prepare.bind(w.db);
    const brokenDb = {
      // Reads (and the ensure) work; the ledger INSERT is what fails.
      exec: (sql) => w.db.exec(sql),
      prepare: (sql) => {
        if (/program_lane_outcomes/.test(sql) && /INSERT/.test(sql)) throw new Error('disk is on fire');
        return realPrepare(sql);
      },
    };
    const written = await S.recordLaneOutcome(lane.ticket_id, { db: brokenDb, now: AT });
    assert.deepEqual(written, { ok: false, code: 'write_failed' });
    // The shape the end door relies on: `recordLaneOutcome` resolves, so a lane end cannot break on it.
    assert.equal((await S.buildLaneOutcomeRow(lane.ticket_id, { db: w.db, now: AT })).ok, true);
    assert.deepEqual(await S.recordLaneOutcome('', { db: w.db }), { ok: false, code: 'lane_unknown' });
    assert.deepEqual(await S.recordLaneOutcome('lane_0000000000000000', { db: w.db }), { ok: false, code: 'lane_unknown' });
    assert.deepEqual(await S.recordLaneOutcome(lane.ticket_id, {}), { ok: false, code: 'db_unavailable' });
  });
});

S.describe('settlement: an unsettled row is recomputed, a settled one is not', () => {
  S.test('a queued job holds the lane at unmeasured/unsettled; the job landing settles it to delivered', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-settle-'));
    try {
      const w = popenStore.settlementWorld(root, 'queued');
      const first = await S.recordLaneOutcome(w.ticket, w.deps);
      assert.equal(first.ok, true);
      assert.equal(first.row.label, 'unmeasured', 'a job that has not landed is not a model failure');
      assert.equal(first.row.settled, 0);
      assert.equal(JSON.parse(first.row.counts_json).landing_pending, 1);
      assert.equal(w.db.prepare('SELECT settled FROM program_lane_outcomes WHERE ticket_id = ?').get(w.ticket).settled, 0);

      // The gate lands. The row is recomputed from the SAME facts, through the same writer.
      popenStore.writeLandingJob(path.join(root, 'landing', 'jobs'), 'job_settle_1', 'sess-tl-settle', 'landed');
      const refresh = await S.refreshUnsettledLaneOutcomes(w.deps, { limit: 10 });
      assert.deepEqual(refresh, { refreshed: 1, settled: 1 });
      const row = w.db.prepare('SELECT * FROM program_lane_outcomes WHERE ticket_id = ?').get(w.ticket);
      assert.equal(row.label, 'delivered');
      assert.equal(row.settled, 1);
      assert.equal(JSON.parse(row.counts_json).landed, 1);
      assert.equal(JSON.parse(row.counts_json).landing_pending, 0);

      // Nothing is unsettled any more, so a second refresh visits nothing (no churn, no re-read).
      assert.deepEqual(await S.refreshUnsettledLaneOutcomes(w.deps, { limit: 10 }), { refreshed: 0, settled: 0 });
      assert.equal(w.db.prepare('SELECT computed_at FROM program_lane_outcomes WHERE ticket_id = ?').get(w.ticket).computed_at, AT);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('a job that FAILS while the lane is unsettled settles it as not_delivered', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-settle-fail-'));
    try {
      // A stopped lane (not_delivered needs a dropped/stopped outcome) whose gate was still running
      // when it ended. While the job is queued the row is unmeasured — the gate might still land.
      const w = popenStore.settlementWorld(root, 'queued', 'stopped');
      const first = await S.recordLaneOutcome(w.ticket, w.deps);
      assert.equal(first.row.label, 'unmeasured');
      assert.equal(first.row.settled, 0);
      // The gate fails: the SAME row is recomputed and the landing failure is now the model-attributable
      // fact (`landing_failed`).
      popenStore.writeLandingJob(path.join(root, 'landing', 'jobs'), 'job_settle_1', 'sess-tl-settle', 'failed');
      assert.deepEqual(await S.refreshUnsettledLaneOutcomes(w.deps, { limit: 10 }), { refreshed: 1, settled: 1 });
      const row = w.db.prepare('SELECT * FROM program_lane_outcomes WHERE ticket_id = ?').get(w.ticket);
      assert.equal(row.label, 'not_delivered', 'the landing failure is the model-attributable fact');
      assert.deepEqual(JSON.parse(row.failure_codes), ['landing_failed']);
      assert.equal(row.settled, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('a terminal-but-unfinished parked_conflict job stays pending — unmeasured, unsettled, still refreshed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-settle-parked-'));
    try {
      // `parked_conflict` is TERMINAL (the runner never re-picks it) but it is NOT an answer: a later
      // `land submit` resumes it, so the lane's landing story is not over. It must stay UNSETTLED, or a
      // lane that later lands would be frozen as not_delivered/unmeasured forever.
      const w = popenStore.settlementWorld(root, 'parked_conflict');
      const first = await S.recordLaneOutcome(w.ticket, w.deps);
      assert.equal(first.ok, true);
      assert.equal(first.row.label, 'unmeasured', 'a parked conflict is not a landed outcome');
      assert.equal(first.row.settled, 0);
      const counts = JSON.parse(first.row.counts_json);
      assert.equal(counts.landing_pending, 1);
      assert.equal(counts.landed, 0);
      assert.equal(counts.landing_failed, 0);
      assert.equal(counts.landing_canceled, 0);
      assert.equal(w.db.prepare('SELECT settled FROM program_lane_outcomes WHERE ticket_id = ?').get(w.ticket).settled, 0);

      // Still picked by the refresh (settled = 0) and re-derived to the same pending verdict — no freeze.
      assert.deepEqual(await S.refreshUnsettledLaneOutcomes(w.deps, { limit: 10 }), { refreshed: 1, settled: 0 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('the refresh is bounded, tolerates a store with no ledger at all, and never throws', async () => {
    const bare = new Database(':memory:');
    S.OPEN_DBS.push(bare);
    assert.deepEqual(await S.refreshUnsettledLaneOutcomes({ db: bare }, { limit: 5 }), { refreshed: 0, settled: 0 });
    assert.deepEqual(await S.refreshUnsettledLaneOutcomes({}, { limit: 5 }), { refreshed: 0, settled: 0 });

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-settle-limit-'));
    try {
      const w = popenStore.settlementWorld(root, 'queued');
      await S.recordLaneOutcome(w.ticket, w.deps);
      // A limit of 0 (or a non-integer) falls back to the 200 default rather than reading nothing.
      assert.deepEqual(await S.refreshUnsettledLaneOutcomes(w.deps, { limit: 0 }), { refreshed: 1, settled: 0 });
      assert.deepEqual(await S.refreshUnsettledLaneOutcomes({ getDb: () => w.db, now: AT, landingRootDir: path.join(root, 'landing') }), { refreshed: 1, settled: 0 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('the backfill runs the refresh after a write, and reports it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-settle-backfill-'));
    try {
      const w = popenStore.settlementWorld(root, 'queued');
      // The same handle the world opened: the backfill writes into it, so the run does not need a second
      // connection to the same file.
      const written = await S.backfill.runBackfill({
        db: w.db, dryRun: false, landingDir: path.join(root, 'landing', 'jobs'), now: AT,
      });
      assert.equal(written.written, 1);
      assert.equal(written.rows[0].settled, 0, 'the lane is written unsettled while its job is queued');
      // The row was just written by this same walk, so the refresh re-runs it and settles nothing new.
      assert.deepEqual(written.refresh, { refreshed: 1, settled: 0 });
      // A dry run writes nothing, so it has nothing to refresh.
      const dry = await S.backfill.runBackfill({
        db: w.db, dryRun: true, landingDir: path.join(root, 'landing', 'jobs'), now: AT,
      });
      assert.deepEqual(dry.refresh, { refreshed: 0, settled: 0 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ *
 * The backfill over a matching fixture
 * ------------------------------------------------------------------ */

// The measured shapes, as a fixture. One row per lane: what ended_json says, whether its session landed a job,
// whether its reports left a criterion unmet, and any structured error its transcript carries. The
// `expect` column is the label rule applied by hand — and the fixture is built so the aggregate is the expected
// reading: a delivered lane landed, a not_delivered lane carries a model-attributable cause, and a
// completed lane with no landing (or a lane dropped as superseded) stays UNMEASURED.
S.FIXTURE = Object.freeze([
  { n: 1, laneClass: 'design', model: 'model-alpha', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 2, laneClass: 'design', model: 'model-alpha', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 3, laneClass: 'design', model: 'model-alpha', outcome: 'stopped', error: 'API Error: 529 Overloaded', usage: 250000, expect: 'not_delivered' },
  { n: 4, laneClass: 'design', model: 'model-beta', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 5, laneClass: 'design', model: 'model-beta', outcome: 'completed', expect: 'unmeasured' },
  { n: 6, laneClass: 'design', model: 'model-beta', outcome: 'dropped', dropCause: 'model_failed', expect: 'not_delivered' },
  { n: 7, laneClass: 'implementation', model: 'model-alpha', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 8, laneClass: 'implementation', model: 'model-alpha', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 9, laneClass: 'implementation', model: 'model-alpha', outcome: 'completed', landed: true, criteriaUnmet: true, expect: 'unmeasured' },
  // (lane 9 IS the gap case: a completed lane that landed but left a done criterion unmet — the
  //  `delivered` requires `criteriaUnmet === 0`, so it is unmeasured, never a delivered lane.)
  { n: 10, laneClass: 'implementation', model: 'model-alpha', outcome: 'dropped', dropCause: 'model_failed', expect: 'not_delivered' },
  { n: 11, laneClass: 'implementation', model: 'model-beta', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 12, laneClass: 'implementation', model: 'model-beta', outcome: 'stopped', error: "There's an issue with the selected model (model-beta)", expect: 'not_delivered' },
  { n: 13, laneClass: 'risky', model: 'model-alpha', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 14, laneClass: 'risky', model: 'model-alpha', outcome: 'completed', expect: 'unmeasured' },
  { n: 15, laneClass: 'risky', model: 'model-alpha', outcome: 'completed', expect: 'unmeasured' },
  { n: 16, laneClass: 'risky', model: 'model-alpha', outcome: 'dropped', dropCause: 'model_failed', expect: 'not_delivered' },
  { n: 17, laneClass: 'risky', model: 'model-beta', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 18, laneClass: 'risky', model: 'model-beta', outcome: 'stopped', error: 'server_tool_unsupported: this route cannot run Anthropic server tools (web_search)', expect: 'not_delivered' },
  { n: 19, laneClass: 'mechanical', model: 'model-alpha', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 20, laneClass: 'mechanical', model: 'model-alpha', outcome: 'dropped', dropCause: 'model_failed', expect: 'not_delivered' },
  // A measured footnote: "opus · mechanical 10 drops are mostly superseded duplicate lanes" — the rule keeps them
  // OUT of not_delivered, which is the whole reason drop_cause exists.
  { n: 21, laneClass: 'mechanical', model: 'model-alpha', outcome: 'dropped', dropCause: 'superseded', expect: 'unmeasured' },
  { n: 22, laneClass: 'mechanical', model: 'model-alpha', outcome: 'dropped', dropCause: 'superseded', expect: 'unmeasured' },
  { n: 23, laneClass: 'mechanical', model: 'model-beta', outcome: 'dropped', dropCause: 'superseded', expect: 'unmeasured' },
  { n: 24, laneClass: 'mechanical', model: 'model-beta', outcome: 'dropped', dropCause: 'model_failed', expect: 'not_delivered' },
  { n: 25, laneClass: 'implementation', model: 'model-gamma', outcome: 'completed', landed: true, expect: 'delivered' },
  { n: 26, laneClass: 'implementation', model: 'model-gamma', outcome: 'stopped', error: 'API Error: 500 Internal Server Error', expect: 'not_delivered' },
  { n: 27, laneClass: 'risky', model: null, outcome: 'dropped', dropCause: 'model_failed', expect: 'not_delivered' },
  // The `open` column: not ended, so the backfill never looks at them.
  { n: 28, laneClass: 'design', model: 'model-beta', outcome: null, expect: 'skipped' },
  { n: 29, laneClass: 'implementation', model: 'model-beta', outcome: null, expect: 'skipped' },
]);

S.EXPECTED_TOTALS = Object.freeze({ delivered: 10, not_delivered: 10, unmeasured: 7 });

S.describe('the backfill reproduces the fixture\'s label counts', () => {
  S.test('dry run computes the labels, writes nothing, and a write stores exactly what the dry run printed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-'));
    try {
      const tree = popenStore.buildFixture(root);
      const db = new Database(tree.dbPath, { readonly: true });
      let dry;
      try {
        dry = await S.backfill.runBackfill({ db, dryRun: true, landingDir: tree.jobsDir, now: AT });
        assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'program_lane_outcomes'").get(), undefined,
          'the dry run writes no DDL either');
      } finally {
        db.close();
      }
      assert.equal(dry.lanes, 27, 'only ENDED lanes are visited (the `open` column is skipped)');
      assert.equal(dry.written, 0, 'a dry run writes nothing');
      assert.deepEqual(dry.refused, []);
      assert.deepEqual(
        { delivered: dry.counts.delivered, not_delivered: dry.counts.not_delivered, unmeasured: dry.counts.unmeasured },
        S.EXPECTED_TOTALS,
      );

      // Per-lane: the label is derived from the rows/files, never from the fixture's own `expect`.
      const byTicket = new Map(dry.rows.map((row) => [row.ticket_id, row]));
      for (const lane of S.FIXTURE) {
        if (!lane.outcome) continue;
        const row = byTicket.get(`lane_0000000000000${String(lane.n).padStart(3, '0')}`);
        assert.ok(row, `no row computed for lane ${lane.n}`);
        assert.equal(row.label, lane.expect, `lane ${lane.n} (${lane.laneClass} · ${lane.model})`);
      }
      // The failure codes came from the structured records (the three signals).
      assert.deepEqual(JSON.parse(byTicket.get('lane_0000000000000003').failure_codes), ['api_error:529']);
      assert.deepEqual(JSON.parse(byTicket.get('lane_0000000000000018').failure_codes), ['tool_unsupported:WebSearch']);
      assert.deepEqual(JSON.parse(byTicket.get('lane_0000000000000012').failure_codes), ['model_error']);
      // Observed needs, from tool calls and token counts.
      assert.deepEqual(JSON.parse(byTicket.get('lane_0000000000000003').needs_observed), ['long_context']);
      assert.deepEqual(JSON.parse(byTicket.get('lane_0000000000000018').needs_observed), []);
      // ...and the per-(model · class) view carries the same numbers (the cross-tab).
      assert.deepEqual(dry.counts.by_key['model-alpha · mechanical'], { delivered: 1, not_delivered: 1, unmeasured: 2 });

      // The write: same function, same numbers, and now the rows exist.
      const writeDb = new Database(tree.dbPath);
      let written;
      try {
        written = await S.backfill.runBackfill({ db: writeDb, dryRun: false, landingDir: tree.jobsDir, now: AT });
        assert.equal(written.written, 27);
        assert.deepEqual(written.counts, dry.counts, 'the dry run and the write cannot disagree — one builder');
        assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM program_lane_outcomes').get().n, 27, 'exactly one row per ended lane');
        assert.equal(writeDb.prepare('SELECT COUNT(DISTINCT ticket_id) AS n FROM program_lane_outcomes').get().n, 27);
      } finally {
        writeDb.close();
      }
      // `--limit` visits a prefix only.
      const limited = new Database(tree.dbPath, { readonly: true });
      try {
        assert.equal((await S.backfill.runBackfill({ db: limited, dryRun: true, landingDir: tree.jobsDir, limit: 5 })).lanes, 5);
      } finally {
        limited.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('the CLI is dry-run by default and writes only with an explicit flag', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-cli-'));
    try {
      const tree = popenStore.buildFixture(root);
      const dry = await popenStore.runCli(['--db', tree.dbPath, '--landing-dir', tree.jobsDir]);
      assert.equal(dry.code, 0);
      assert.match(dry.stdout, /27 ended lane\(s\)/);
      assert.match(dry.stdout, /would write 27 row\(s\)/);
      assert.match(dry.stdout, /delivered 10 · not_delivered 10 · unmeasured 7/);
      const untouched = new Database(tree.dbPath, { readonly: true });
      try {
        assert.equal(untouched.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'program_lane_outcomes'").get(), undefined);
      } finally {
        untouched.close();
      }

      const wrote = await popenStore.runCli(['--db', tree.dbPath, '--landing-dir', tree.jobsDir, '--write', '--json']);
      assert.equal(wrote.code, 0);
      const report = JSON.parse(wrote.stdout);
      assert.equal(report.dry_run, false);
      assert.equal(report.written, 27);
      const after = new Database(tree.dbPath, { readonly: true });
      try {
        assert.equal(after.prepare('SELECT COUNT(*) AS n FROM program_lane_outcomes').get().n, 27);
      } finally {
        after.close();
      }

      // A typo'd flag is an error (exit 2), not a silent dry run — and it writes nothing.
      const bad = await popenStore.runCli(['--db', tree.dbPath, '--nope']);
      assert.equal(bad.code, 2);
      assert.match(bad.stderr, /unknown argument: --nope/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('the writer refuses a live-database write without the explicit override', () => {
    const tmp = path.join(os.tmpdir(), 'lane-outcomes-guard', 'core.db');
    assert.equal(S.backfill.isUnderLiveDataDir(tmp), false, 'a tmpdir database is not the live store');
    const live = path.join(require('../../../lib/data-dir').getDataDir(), 'core.db');
    assert.equal(S.backfill.isUnderLiveDataDir(live), true, 'the live store is refused by name, before any open');
    assert.deepEqual(S.backfill.parseArgs(['--db', 'x.db', '--write']), { db: 'x.db', write: true, json: false, landingDir: null, limit: null, allowLiveDb: false, help: false });
    assert.equal(S.backfill.parseArgs(['--db']).error, undefined, 'a missing value is caught later by the fs check');
    assert.match(S.backfill.parseArgs(['--nope']).error, /unknown argument/);
    assert.match(S.backfill.parseArgs(['--limit', '0']).error, /positive integer/);
    assert.equal(S.backfill.parseArgs(['--dry-run']).write, false, 'the explicit no-op alias');
    assert.equal(S.backfill.parseArgs(['--apply']).write, true, 'the sibling script\'s spelling of --write');
  });
});

/* ------------------------------------------------------------------ *
 * The scorecard lane table reads the ledger
 * ------------------------------------------------------------------ */

S.describe('lead-scorecard.js reads program_lane_outcomes', () => {
  function ledgerFixture(dbPath, { withLedger }) {
    const db = new S.DatabaseSync(dbPath);
    db.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT, lane_class TEXT, model_choice_json TEXT, ended_json TEXT, ctm_session_id TEXT, created_at TEXT)');
    const insertLane = db.prepare('INSERT INTO program_lanes (ticket_id, program_id, lane_class, model_choice_json, ended_json, ctm_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    if (withLedger) {
      db.exec(`CREATE TABLE program_lane_outcomes (
        ticket_id TEXT PRIMARY KEY, machine_id TEXT, role TEXT, harness TEXT, model TEXT, route TEXT,
        lane_class TEXT, work_shape TEXT, needs_declared TEXT, needs_observed TEXT, label TEXT,
        failure_codes TEXT, drop_cause TEXT, model_history TEXT, rule_ids TEXT, choice_source TEXT,
        counts_json TEXT, ended_at TEXT, computed_at TEXT)`);
    }
    const insertOutcome = withLedger
      ? db.prepare('INSERT INTO program_lane_outcomes (ticket_id, machine_id, model, lane_class, label, failure_codes, ended_at, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      : null;
    const rows = [
      ['lane_a1', 'mechanical', 'model-alpha', { model: 'model-alpha', source: 'rule' }, { outcome: 'dropped' }, 'not_delivered', []],
      ['lane_a2', 'mechanical', 'model-alpha', { model: 'model-alpha', source: 'rule' }, { outcome: 'dropped' }, 'unmeasured', []],
      ['lane_a3', 'mechanical', 'model-alpha', { model: 'model-alpha', source: 'rule' }, { outcome: 'completed' }, 'delivered', []],
      ['lane_b1', 'design', 'model-beta', { model: 'model-beta', source: 'escalation' }, { outcome: 'stopped' }, 'not_delivered', ['escalated', 'api_error:500']],
      ['lane_b2', 'design', 'model-beta', { model: 'model-beta', source: 'rule' }, { outcome: 'completed' }, 'delivered', []],
    ];
    for (const [ticket, laneClass, model, choice, ended, label, codes] of rows) {
      insertLane.run(ticket, 'prg_1', laneClass, JSON.stringify(choice), JSON.stringify(ended), `sess-${ticket}`, AT);
      if (insertOutcome) insertOutcome.run(ticket, 'box-1', model, laneClass, label, JSON.stringify(codes), AT, AT);
    }
    return db;
  }

  S.test('with the ledger present the table is the ledger\'s (labels, not re-derived outcomes)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-scorecard-'));
    try {
      const dbPath = path.join(root, 'core.db');
      ledgerFixture(dbPath, { withLedger: true }).close();
      const db = new S.DatabaseSync(dbPath, { readOnly: true });
      try {
        const table = S.scorecard.readLaneClassTable(db);
        assert.equal(table.available, true);
        assert.equal(table.source, 'ledger');
        const mechanical = table.rows.find((row) => row.lane_class === 'mechanical');
        assert.deepEqual(
          { lanes: mechanical.lanes, delivered: mechanical.delivered, not_delivered: mechanical.not_delivered, unmeasured: mechanical.unmeasured },
          { lanes: 3, delivered: 1, not_delivered: 1, unmeasured: 1 },
        );
        const design = table.rows.find((row) => row.lane_class === 'design');
        assert.equal(design.escalations, 1, 'the escalation count comes from the row\'s own failure codes');
        const lines = S.scorecard.renderLaneClassTable(table).join('\n');
        assert.match(lines, /program_lane_outcomes/, 'the header says where the numbers came from');
        assert.match(lines, /not_delivered/);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('without the ledger (a store the backfill has not reached) the lanes read is unchanged', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-outcomes-scorecard-'));
    try {
      const dbPath = path.join(root, 'core.db');
      ledgerFixture(dbPath, { withLedger: false }).close();
      const db = new S.DatabaseSync(dbPath, { readOnly: true });
      try {
        const table = S.scorecard.readLaneClassTable(db);
        assert.equal(table.source, 'lanes');
        const mechanical = table.rows.find((row) => row.lane_class === 'mechanical');
        assert.equal(mechanical.lanes, 3);
        assert.equal(mechanical.dropped, 2);
        assert.equal(mechanical.completed, 1);
        assert.match(S.scorecard.renderLaneClassTable(table).join('\n'), /from program_lanes/);
        // A store with no program tables at all still answers an empty table (never a crash).
        const bare = new S.DatabaseSync(path.join(root, 'bare.db'));
        bare.exec('CREATE TABLE other (id TEXT)');
        try {
          assert.deepEqual(S.scorecard.readLaneClassTable(bare), { rows: [], available: false, source: 'lanes' });
        } finally {
          bare.close();
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// "Ledger completeness": the SOURCE SCAN. The first pass wired the three end writers it knew about;
// every later end path (a `dropped` report, the owner's program close, the watchdog's release backfill,
// an auto-close, a failed launch) is a writer too, and each must record the ledger row. This test reads
// `lib/program/*.js`, finds every file that writes a lane `ended_json`, and fails the moment a new one
// appears that never calls `recordLaneOutcome` — so a new end path cannot ship invisible.
S.describe('every lane ended_json writer calls recordLaneOutcome', () => {
  // A lane-end write: an `endedJson:`/`endedJson =` given a JSON.stringify, a pre-built `record`, or an
  // `ended` object. `endedJson: null` (a CLEAR — un-ending a lane) is deliberately not a match.
  const WRITE_RE = /endedJson\s*[:=]\s*(JSON\.stringify\(|record\b|ended\b)/;
  // The ONE legitimate non-lane write: program-ops.js's PROGRAM row end (`programs.ended_json`), which
  // has no lane outcome to record. Matched by its own line, never by file.
  const PROGRAM_ROW_LINE = /state:\s*'ended'/;

  function laneEndWriters() {
    const dir = path.join(S.__dirname, '..', 'lib', 'program');
    const writers = [];
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith('.js')) continue;
      const lines = fs.readFileSync(path.join(dir, name), 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (!WRITE_RE.test(line)) return;
        if (name === 'program-ops.js' && PROGRAM_ROW_LINE.test(line)) return;
        writers.push({ file: name, line: index + 1, text: line.trim() });
      });
    }
    return { dir, writers };
  }

  S.test('the writer set is exactly the known end paths, and each calls recordLaneOutcome', () => {
    const { dir, writers } = laneEndWriters();
    const files = [...new Set(writers.map((w) => w.file))];
    // A new FILE here is a new end path: add it to this list AND make it record the row (an in-file write
    // is covered below). lane-ended-ack.js AMENDS an ended record, so it is listed but not call-checked.
    assert.deepEqual(files, [
      'lane-close.js', 'lane-create-remote.js', 'lane-create.js', 'lane-ended-ack.js', 'program-close.js',
      'program-ops.js', 'report.js', 'watchdog-lane-steps.js', 'watchdog.js',
    ], 'the lane ended_json writer set changed');
    for (const file of files.filter((f) => f !== 'lane-ended-ack.js')) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.match(source, /recordLaneOutcome\(/, `${file} writes a lane ended_json but never calls recordLaneOutcome`);
    }
  });

  S.test('the scan can actually see a writer (it is not failing open on an empty match)', () => {
    const { writers } = laneEndWriters();
    assert.ok(writers.length >= 7, `expected the known lane end writes, found ${writers.length}`);
    assert.ok(writers.some((w) => w.file === 'report.js'), 'report.js writes a dropped lane end');
  });
});

/* ================================================================== *
 * The lane-outcome
 * ledger's 20 POLICY columns and the recordLaneOutcome writer. Folded in from
 * tests/lane-outcome-policy-columns.test.js (identical tests) to keep the test-file count and
 * test reach at their ceilings; only the moved block's policy* helpers were renamed.
 * ================================================================== */

// The 20 policy columns, in the migration's order — its own list read back, so the assertion
// cannot drift from the DDL the way a second hand-typed copy would.
S.POLICY_COLUMNS = Object.freeze(S.LANE_OUTCOME_POLICY_ALTERS.map((sql) => S.columnNameOf(sql)));

S.describe('v89 adds exactly the 20 policy columns, idempotently', () => {
  S.test('a fresh handle gets the v78 base table plus all 20 columns, and a second run is a no-op', () => {
    const db = new Database(':memory:');
    S.OPEN_DBS.push(db);
    S.ensureLaneOutcomePolicyColumnsSchema({ getDb: () => db });
    const columns = popenStore.columnsOf(db, 'program_lane_outcomes');
    assert.deepEqual(S.POLICY_COLUMNS.length, 20, 'exactly the 20 policy columns');
    for (const column of S.POLICY_COLUMNS) assert.ok(columns.includes(column), `missing column ${column}`);
    // v78's own base columns are still there (v89 ran the v78 ensure first).
    for (const base of ['ticket_id', 'label', 'settled']) assert.ok(columns.includes(base), `lost v78 column ${base}`);

    const first = JSON.stringify(db.pragma("table_info('program_lane_outcomes')"));
    S.ensureLaneOutcomePolicyColumnsSchema({ getDb: () => db });
    assert.equal(JSON.stringify(db.pragma("table_info('program_lane_outcomes')")), first, 'a second run is a no-op');
  });

  S.test('on a v78 table WITH rows the existing values survive and the new columns default to [] / NULL', () => {
    const db = new Database(':memory:');
    S.OPEN_DBS.push(db);
    // A pre-v89 store: v78's table only, one settled row already written.
    S.ensureProgramLaneOutcomesSchema({ getDb: () => db });
    db.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO program_lanes (ticket_id) VALUES (?)').run('lane_pre_v89');
    db.prepare(`INSERT INTO program_lane_outcomes
      (ticket_id, machine_id, role, lane_class, label, ended_at, computed_at, settled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run('lane_pre_v89', 'box-1', 'tl', 'design', 'delivered', POLICY_AT, POLICY_AT, 1);

    S.ensureLaneOutcomePolicyColumnsSchema({ getDb: () => db });

    const row = db.prepare('SELECT * FROM program_lane_outcomes WHERE ticket_id = ?').get('lane_pre_v89');
    assert.equal(row.machine_id, 'box-1', 'existing values are kept');
    assert.equal(row.label, 'delivered');
    assert.equal(row.settled, 1);
    assert.equal(row.judgement_kinds, '[]', 'the intended default, never NULL');
    for (const column of S.POLICY_COLUMNS.filter((c) => c !== 'judgement_kinds')) {
      assert.equal(row[column], null, `${column} defaults to NULL on a pre-v89 row`);
    }
  });

  S.test("the lead_role CHECK rejects 'other'", () => {
    const db = new Database(':memory:');
    S.OPEN_DBS.push(db);
    S.ensureLaneOutcomePolicyColumnsSchema({ getDb: () => db });
    db.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO program_lanes (ticket_id) VALUES (?)').run('lane_check');
    db.prepare(`INSERT INTO program_lane_outcomes (ticket_id, machine_id, role, lane_class, label, ended_at, computed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run('lane_check', 'box-1', 'tl', 'design', 'delivered', POLICY_AT, POLICY_AT);

    assert.throws(
      () => db.prepare('UPDATE program_lane_outcomes SET lead_role = ? WHERE ticket_id = ?').run('other', 'lane_check'),
      /CHECK constraint failed/,
    );
    // The two accepted values write fine.
    for (const role of ['strong', 'economy']) {
      db.prepare('UPDATE program_lane_outcomes SET lead_role = ? WHERE ticket_id = ?').run(role, 'lane_check');
      assert.equal(db.prepare('SELECT lead_role FROM program_lane_outcomes WHERE ticket_id = ?').get('lane_check').lead_role, role);
    }
  });
});

/* ------------------------------------------------------------------ *
 * The row builder
 * ------------------------------------------------------------------ */



// Computed, never a hex literal: a literal beside a `*KEY` name reads as a secret to the privacy scan.
S.PAIR_KEY = require('../../../lib/lane-policy/role-pair').pairKeyOf(STRONG_MODEL, ECONOMY_MODEL);

S.SETTLED = () => ({ landed: 1, failed: 0, canceled: 0, pending: 0 });

S.describe('a settled economy lane fills cell/pair/review/role columns from its marker', () => {
  S.test('two verdict rows (request_changes then approve) → rounds 2, first request_changes, role economy', async () => {
    const ticket = 'lane_policy_000000000001';
    const { db, ticket: id } = popenStore.policyWorld({ ticket, modelChoice: { model: ECONOMY_MODEL, route: null, source: 'rule' } });
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket }));
    try {
      // The lane now points at the marked worktree (a later placement write, as production does).
      S.createProgramStore({ getCoreDb: () => db }).mutate('programLaneUpdate', { ticketId: id, placementJson, updatedAt: POLICY_AT });
      popenStore.addFinalReviews(db, id);

      const written = await S.recordLaneOutcome(id, { db, now: POLICY_AT, readLanding: S.SETTLED });
      assert.equal(written.ok, true);
      const row = db.prepare('SELECT * FROM program_lane_outcomes WHERE ticket_id = ?').get(id);

      assert.equal(row.settled, 1, 'the injected landing reader reports no queued job');
      assert.equal(row.review_rounds, 2);
      assert.equal(row.first_review_verdict, 'request_changes', 'the EARLIEST verdict by requested_at');
      assert.equal(row.takeover_trigger, null, 'a rule lane never took over');
      assert.equal(row.lead_role, 'economy', 'the first model is the marker economy model');
      assert.equal(row.cell, 'bugfix/recipe/ordinary');
      assert.equal(row.pair_key, S.PAIR_KEY);
      assert.equal(row.work_type, 'bugfix');
      assert.equal(row.nature, 'recipe');
      assert.equal(row.risk, 'ordinary');
      assert.equal(row.strong_model, STRONG_MODEL);
      assert.equal(row.economy_model, ECONOMY_MODEL);
      assert.equal(row.policy_basis, 'calibrated');
      assert.equal(row.review_level_initial, 'L0', 'raisedFrom wins over reviewLevel');
      assert.equal(row.review_level_final, 'L1');
      assert.equal(row.judgement_kinds, JSON.stringify(['external_contract']));
      // The two always-NULL columns.
      assert.equal(row.escapes_7d, null);
      assert.equal(row.nature_observed, null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('cost: the injected per-session costs are summed and split across the marker pair', async () => {
    const ticket = 'lane_policy_000000000002';
    const { db } = popenStore.policyWorld({ ticket, modelChoice: { model: ECONOMY_MODEL, route: null, source: 'rule' } });
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket }));
    try {
      S.createProgramStore({ getCoreDb: () => db }).mutate('programLaneUpdate', { ticketId: ticket, placementJson, updatedAt: POLICY_AT });
      const deps = {
        db, now: POLICY_AT, readLanding: S.SETTLED,
        readLaneCost: () => [{ model: ECONOMY_MODEL, usd: 1.5 }, { model: STRONG_MODEL, usd: 2.5 }, { model: 'other-model', usd: 9 }],
      };
      const built = await S.buildLaneOutcomeRow(ticket, deps);
      assert.equal(built.row.cost_usd_total, 13, 'every session in the tree is summed from the reader');
      assert.equal(built.row.cost_usd_strong, 2.5);
      assert.equal(built.row.cost_usd_economy, 1.5);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  S.test('with no cost reader wired all three cost columns are NULL (no new pricing logic in the builder)', async () => {
    const w = popenStore.policyWorld({ ticket: 'lane_policy_000000000003' });
    const built = await S.buildLaneOutcomeRow(w.ticket, { db: w.db, now: POLICY_AT, readLanding: S.SETTLED });
    assert.equal(built.row.cost_usd_total, null);
    assert.equal(built.row.cost_usd_strong, null);
    assert.equal(built.row.cost_usd_economy, null);
  });

  S.test('no verdict row → review_rounds 0 for a final lane, NULL for a non-final lane', async () => {
    const ticket = 'lane_policy_000000000004';
    const { db } = popenStore.policyWorld({ ticket });
    const { root, placementJson } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket, reviewPolicy: 'final' }));
    const { root: root2, placementJson: p2 } = popenStore.markedWorktree(popenStore.economyMarker({ ticketId: ticket, reviewPolicy: 'none' }));
    try {
      const store = S.createProgramStore({ getCoreDb: () => db });
      store.mutate('programLaneUpdate', { ticketId: ticket, placementJson, updatedAt: POLICY_AT });
      assert.equal((await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED })).row.review_rounds, 0);
      store.mutate('programLaneUpdate', { ticketId: ticket, placementJson: p2, updatedAt: POLICY_AT });
      assert.equal((await S.buildLaneOutcomeRow(ticket, { db, now: POLICY_AT, readLanding: S.SETTLED })).row.review_rounds, null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(root2, { recursive: true, force: true });
    }
  });
});