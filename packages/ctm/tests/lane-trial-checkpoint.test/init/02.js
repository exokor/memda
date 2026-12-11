// @test-inputs: ../../../lib/lane-trial/checkpoint.js ../../../lib/lane-trial/checkpoint-brief.js ../../../lib/lane-trial/store.js ../../../lib/lane-trial/guardrail.js ../../../lib/lane-trial/enroll.js ../../../lib/lane-trial/report.js ../../../lib/storage/lane-trial-store.js ../../../lib/migrations/v85-lane-trials.js ../../../lib/api/programs/ ../../../lib/program/lane-create.js ../../../lib/program/board.js ../../../lib/program/watchdog.js ../../../bin/lane-trial-report.js ../../../../../tools/checkpoint-receipt-check.js ../../../../agent/lib/program-tools.js ../../../../agent/memory/ctm-context-client/parts/02-program-lane.js
'use strict';
const S = require('../state');
const pmemoryDb = require('../parts/01-memory-db');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
// A writing lane must declare a scope, and the trial's own eligibility rule reads it
// (`economyEligibility` → `scope_paths_required`), so the door fixture names a real, tracked,
// repo-relative, NON-protected file — taken from the tree's layout, never re-spelled.
const CTM_DIR = require('../../../../../tools/lib-repo-layout').projectDirs().ctm;
const AT = '2026-11-25T00:00:00.000Z';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const ARM_B_MODEL = 'deepseek-v4p1-flash';
const DOOR_EM = 'sess-em';



test('buildTrialReport yields every report column over a 12-ended-lane-per-arm fixture', () => {
  const report = S.buildTrialReport(pmemoryDb.trialFixture(), { now: AT });
  const { A, B } = report.arms;

  // enrolled / ended / open / landed
  assert.deepEqual([A.enrolled, A.ended, A.open, A.landed], [12, 12, 0, 10]);
  assert.deepEqual([B.enrolled, B.ended, B.open, B.landed], [12, 12, 0, 12]);

  // landed_clean, clean_rate and the Wilson 95% CI bounds
  assert.equal(A.landed_clean, 8);
  assert.equal(A.clean_rate, 0.666667);
  assert.ok(Math.abs(A.clean_rate_ci.lo - 0.390618) < 1e-6, `A ci.lo ${A.clean_rate_ci.lo}`);
  assert.ok(Math.abs(A.clean_rate_ci.hi - 0.861882) < 1e-6, `A ci.hi ${A.clean_rate_ci.hi}`);
  assert.equal(B.landed_clean, 10);
  assert.equal(B.clean_rate, 0.833333);
  assert.ok(Math.abs(B.clean_rate_ci.lo - 0.551964) < 1e-6, `B ci.lo ${B.clean_rate_ci.lo}`);
  assert.ok(Math.abs(B.clean_rate_ci.hi - 0.953036) < 1e-6, `B ci.hi ${B.clean_rate_ci.hi}`);

  // rework + fixes_7d
  assert.equal(A.rework, 2, 'a failed-before-landing lane + one reworked label');
  assert.equal(A.fixes_7d, 1);
  assert.equal(B.rework, 0);
  assert.equal(B.fixes_7d, 1);

  // owner_corrections (program decided_by owner + owner_questions from the lane session)
  assert.equal(A.owner_corrections, 2);
  assert.equal(B.owner_corrections, 0);

  // cost_per_landed with the lead / worker / reviewer split and by model
  assert.deepEqual(A.cost, {
    total_usd: 12.75, lead_usd: 12, workers_usd: 0.5, reviewers_usd: 0.25, per_landed_usd: 1.275,
    by_model: { 'm-lead': 12, 'm-w': 0.5, 'm-r': 0.25 },
  });
  assert.deepEqual(B.cost, {
    total_usd: 5.4, lead_usd: 4.8, workers_usd: 0.2, reviewers_usd: 0.4, per_landed_usd: 0.45,
    by_model: { 'm-cheap': 4.8, 'm-w': 0.2, 'm-r': 0.4 },
  });

  // checkpoints: diff/plan, approve, request_changes (= catches), confirmed catches, invalid, medians
  // (counts are per REVIEW ROW: A pushed 3 diff rows — TA3 request_changes tA3a, TA3 approve tA3b,
  //  TA4 approve tA4a — plus 1 plan row whose verdict is also an approve)
  assert.deepEqual(A.checkpoints, {
    diff: 3, plan: 1, approve: 3, request_changes: 1, confirmed_catches: 1, invalid: 0,
    median_confidence: { approve: 90, request_changes: 60 },
  });
  assert.deepEqual(B.checkpoints, {
    diff: 1, plan: 1, approve: 2, request_changes: 0, confirmed_catches: 0, invalid: 0,
    median_confidence: { approve: 77.5, request_changes: null },
  });

  // escalations by trigger
  assert.deepEqual(A.escalations, { count: 2, by_trigger: { stalled: 1, history_switch: 1 } });
  assert.deepEqual(B.escalations, { count: 0, by_trigger: {} });

  // the B-only columns; arm A does not measure them
  assert.equal(B.receipt_violations, 2, 'tb1 + tb2 (the merge and the clean-merge replay are excluded)');
  assert.equal(A.receipt_violations, null);
  assert.equal(B.plan_compliance, 0.5, 'TB3 planned before its first diff review; TB4 did not');
  assert.equal(A.plan_compliance, null);

  // the verdict line + both booleans
  assert.equal(report.verdict.too_few_lanes, false);
  assert.equal(report.verdict.within_10pts, false, '16.67 pts apart');
  assert.equal(report.verdict.cost_ratio_ok, true, '0.45 <= 0.5 * 1.275');
  assert.equal(report.verdict.n.A, 12);
  assert.equal(report.verdict.n.B, 12);
  assert.match(report.verdict.line, /B within 10 pts of A: no; B cost\/landed ≤ 0\.5 × A: yes/);
});

test('below 10 ended lanes per arm the verdict is "too few lanes"', () => {
  const report = S.buildTrialReport(pmemoryDb.trialFixture({ endedPerArm: 9 }), { now: AT });
  assert.equal(report.verdict.too_few_lanes, true);
  assert.equal(report.verdict.within_10pts, null);
  assert.equal(report.verdict.cost_ratio_ok, null);
  assert.match(report.verdict.line, /too few lanes/);
  assert.equal(report.verdict.n.A, 9);
});

test('the CLI prints every arm as JSON, leaves the DB files untouched, and reports no trial', async (t) => {
  const dir = pmemoryDb.makeDataDir(t);
  const corePath = path.join(dir, 'core.db');
  const usagePath = path.join(dir, 'usage.db');

  // A real core.db: the v85 tables verbatim, plus the minimal program_lanes / worker_sessions the
  // report reads (columns copied from the real DDL — v64-program-store.js / db/parts/05-migrate-to.js).
  const core = new Database(corePath);
  core.exec(S.LANE_TRIALS_DDL);
  core.exec(`CREATE TABLE program_lanes (
    ticket_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL,
    lane_class TEXT NOT NULL, why_session TEXT NOT NULL, scope_md TEXT NOT NULL, source_md TEXT NOT NULL,
    repo_root TEXT NOT NULL, ctm_session_id TEXT, machine_id TEXT, harness TEXT,
    model_choice_json TEXT NOT NULL, placement_json TEXT, waiting_on_json TEXT,
    stall_count INTEGER NOT NULL DEFAULT 0, delivery_error TEXT, ended_json TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  core.exec(`CREATE TABLE worker_sessions (
    ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT NOT NULL DEFAULT '', parent_input TEXT NOT NULL DEFAULT '',
    agent TEXT NOT NULL, route_alias TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', report_path TEXT NOT NULL,
    created_at TEXT NOT NULL, terminal_at TEXT NOT NULL DEFAULT '', terminal_status TEXT NOT NULL DEFAULT '',
    failure_json TEXT NOT NULL DEFAULT '', consumed_at TEXT NOT NULL DEFAULT '', acknowledged_at TEXT NOT NULL DEFAULT '',
    hidden_at TEXT NOT NULL DEFAULT '', launch_json TEXT NOT NULL DEFAULT '', runtime_json TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 1);`);
  core.prepare('INSERT INTO lane_trials (id, program_id, title, arm_b_model, reviewer_model, reviewer_route, basis_ruling_id, allocation, target_per_arm, state, pause_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('trl_live', 'prog_live', 'live trial', 'm-b', 'm-rev', 'opencode', 'rul_1', 'alternate', 20, 'active', null, AT, AT);
  core.prepare('INSERT INTO lane_trial_enrollments (ticket_id, trial_id, arm, seq, lead_model, enrolled_at, alloc_json) VALUES (?,?,?,?,?,?,?)')
    .run('TL1', 'trl_live', 'A', 1, 'm-lead', AT, null);
  core.prepare('INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json, stall_count, delivery_error, ended_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('TL1', 'prog_live', 'lane-l1', 'Lane 1', 'implementation', 'multi_wp', 's', 's', '/repo', 'sess_l1', 'm1', 'claude-code', JSON.stringify({ source: 'rule', model: 'm-lead' }), null, null, 0, null, JSON.stringify({ at: AT, outcome: 'completed' }), AT, AT);
  core.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, agent, route_alias, report_path, created_at, launch_json) VALUES (?,?,?,?,?,?,?)')
    .run('sess_l1w', 'sess_l1', 'claude-code', 'anthropic-oauth', '/tmp/report.md', AT, '{}');
  core.close();

  const usage = new Database(usagePath);
  usage.exec(`CREATE TABLE usage_calls (
    call_key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '',
    prompt_id TEXT, ts INTEGER NOT NULL, model TEXT, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0, cache_write_5m INTEGER NOT NULL DEFAULT 0, cache_write_1h INTEGER NOT NULL DEFAULT 0,
    reasoning INTEGER NOT NULL DEFAULT 0, output_final INTEGER NOT NULL DEFAULT 0, basis TEXT NOT NULL DEFAULT 'record',
    cost_micros INTEGER, price_version TEXT, source_file_id INTEGER NOT NULL DEFAULT 0, line_offset INTEGER NOT NULL DEFAULT 0);`);
  usage.prepare('INSERT INTO usage_calls (call_key, provider, session_id, ts, model, cost_micros) VALUES (?,?,?,?,?,?)')
    .run('c1', 'claude', 'sess_l1', 1, 'm-lead', 1000000);
  usage.close();

  // A brain DB whose helper_outcomes carries a lane worker's rework label. The `reworked` row is
  // written FIRST and an `accepted` row second, so a last-row-wins read would miss the rework.
  const brainPath = path.join(dir, 'memda-brain.db');
  const brain = new Database(brainPath);
  brain.exec(`CREATE TABLE helper_outcomes (
    id TEXT PRIMARY KEY, cell_key TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL,
    label TEXT, decision TEXT, worker_id TEXT);`);
  brain.prepare('INSERT INTO helper_outcomes (id, cell_key, kind, seq, label, decision, worker_id) VALUES (?,?,?,?,?,?,?)')
    .run('d1', 'delegate|x|a:m', 'delegate', 1, 'reworked', 'reworked', 'sess_l1w');
  brain.prepare('INSERT INTO helper_outcomes (id, cell_key, kind, seq, label, decision, worker_id) VALUES (?,?,?,?,?,?,?)')
    .run('d2', 'delegate|x|a:m', 'delegate', 2, 'accepted', 'accepted', 'sess_l1w');
  brain.close();

  const beforeCore = fs.readFileSync(corePath);
  const beforeUsage = fs.readFileSync(usagePath);
  const beforeBrain = fs.readFileSync(brainPath);
  const beforeCoreStat = fs.statSync(corePath).mtimeMs;
  const beforeUsageStat = fs.statSync(usagePath).mtimeMs;
  const beforeBrainStat = fs.statSync(brainPath).mtimeMs;

  const run = await pmemoryDb.runReportCli(['--data-dir', dir, '--json']);
  assert.equal(run.code, 0);
  const parsed = JSON.parse(run.output);
  assert.ok(parsed.arms && parsed.arms.A && parsed.arms.B, '--json returns both arms');
  assert.equal(parsed.arms.A.enrolled, 1);
  assert.equal(parsed.arms.A.rework, 1, 'the lane worker\'s brain label is read (reworked, not the later accepted)');
  assert.ok(parsed.verdict && typeof parsed.verdict.line === 'string');
  // Aggregates only: no 36-char uuid reaches the output.
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(run.output), false, 'no uuid in the output');

  // READ-ONLY PROOF: the DB file bytes and mtime are unchanged.
  assert.deepEqual(fs.readFileSync(corePath), beforeCore, 'core.db bytes unchanged');
  assert.deepEqual(fs.readFileSync(usagePath), beforeUsage, 'usage.db bytes unchanged');
  assert.deepEqual(fs.readFileSync(brainPath), beforeBrain, 'memda-brain.db bytes unchanged');
  assert.equal(fs.statSync(corePath).mtimeMs, beforeCoreStat, 'core.db mtime unchanged');
  assert.equal(fs.statSync(usagePath).mtimeMs, beforeUsageStat, 'usage.db mtime unchanged');
  assert.equal(fs.statSync(brainPath).mtimeMs, beforeBrainStat, 'memda-brain.db mtime unchanged');

  // NO TRIAL: an empty core.db prints "no lane trial recorded" and exits 0.
  const emptyDir = pmemoryDb.makeDataDir(t);
  const emptyCore = new Database(path.join(emptyDir, 'core.db'));
  emptyCore.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);');
  emptyCore.close();
  const none = await pmemoryDb.runReportCli(['--data-dir', emptyDir]);
  assert.equal(none.code, 0);
  assert.equal(none.output.trim(), 'no lane trial recorded');
});

// ===================================================================================================
// Lane-create door regression (the `S.laneTrialMutate` binding)
// ===================================================================================================
//
// The production bug: the lane-create door (lib/api/programs/parts/02-handle-post.js) handed its
// enrollment write to `S.laneTrialMutate`, which nothing assigned — so with an active trial EVERY
// enrolled lane create threw `settleEnrollment: laneTrialMutate is required to record an enrollment`
// (a 500). Driving `createLane` directly never sees it (those tests inject `laneTrialMutate` by hand);
// only the real door does. So this reaches the door the way the router does — the `LANE_ROUTES` row for
// `POST /api/programs/:id/lanes` — with a `dbModule.laneTrialStoreMutate` (the seam the trial door
// reads) and a stubbed launch, exactly like the checkpoint HTTP test drives the checkpoint route.


S.DOOR_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: REVIEWER_MODEL, effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});

test('REGRESSION: the HTTP lane-create DOOR enrolls a lane when a trial is live (the `S.laneTrialMutate` binding)', async (t) => {
  const repo = pmemoryDb.mkRepo(t);
  const w = pmemoryDb.world({ workspacePath: repo.root }); // program owns the trial; seq 1 (arm B) is already taken
  w.programStore.mutate('programMemberUpsert', { ctmSessionId: DOOR_EM, programId: w.programId, role: 'em', ticketId: null, joinedAt: AT });
  const launch = { create: [], submit: [], records: [], leadRoutes: [] };
  S.programsApi.configure({
    dbModule: w.dbModule,
    getSetting: (key, def) => (key === 'staffing_defaults' ? S.DOOR_STAFFING : def),
    setSetting: () => {},
    listModelOptions: async () => ([{ model: REVIEWER_MODEL, health: 'healthy' }]),
    machines: [{
      id: '', healthy: true, harnesses: { 'claude-code': { installed: true, authed: true } }, repos: [repo.root],
      sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
    }],
    // The launch seam — no real session starts: the same three spies the direct door tests stub, plus the
    // lead-route writer a routed (economy) lane insists on.
    createSession: async (msg) => { launch.create.push(msg); return { id: msg.id }; },
    submitPrompt: async (args) => { launch.submit.push(args); return { ok: true }; },
    recordBriefSubmission: async (args) => { launch.records.push(args); return { message_id: args.messageId }; },
    writeLeadRoute: async (args) => { launch.leadRoutes.push(args); return { ok: true }; },
    // The economy deps the trial's eligibility rule reads: the delegate pick IS the trial's arm-B model.
    delegateDefault: () => ({ model: ARM_B_MODEL, route: REVIEWER_ROUTE }),
    routeHealth: () => true,
    now: () => new Date(AT),
  });

  const route = S.programsApi.LANE_ROUTES.find((r) => r.method === 'POST' && r.regex.test('/api/programs/prg_1/lanes'));
  assert.equal(typeof (route && route.handler), 'function', 'the lane-create route is registered on LANE_ROUTES');

  const res = pmemoryDb.responseRecorder();
  await pmemoryDb.withRuntimeToken('the-token', () => route.handler(
    pmemoryDb.jsonReq({ slug: 'lane-alpha', lane_class: 'implementation', why_session: 'multi_wp', scope_md: 'Land the alpha piece.', source_md: 'source bytes', repo_root: repo.root, scope_paths: [`${CTM_DIR}/lib/program/report.js`] },
      { bearer: 'the-token', sessionId: DOOR_EM }),
    res, {}, { 1: w.programId },
  ));

  // (1) The door did not 500 — that refusal is exactly what an unbound `S.laneTrialMutate` produced.
  assert.notEqual(res.status, 500, res.body);
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true, res.body);

  // (2) The lane is enrolled for the new ticket on the trial's next arm (the pre-seeded seq 1 is arm B,
  // so `alternate` hands this lane arm A).
  const enrollment = S.store.readEnrollment(w.db, body.ticket_id);
  assert.equal(enrollment.trialId, 'trl_1');
  assert.equal(enrollment.arm, 'A');

  // (3) The lane row's `model_choice_json` records the trial arm.
  const row = w.db.prepare('SELECT model_choice_json FROM program_lanes WHERE ticket_id = ?').get(body.ticket_id);
  const choice = JSON.parse(row.model_choice_json);
  assert.equal(choice.trial.arm, 'A');
  assert.equal(choice.source, 'trial');
});