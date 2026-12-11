'use strict';

// @test-inputs: ../lib/program/lane-model.js ../lib/program/program-ops.js ../bin/lane-model-backfill.js ../lib/program/staffing.js ../lib/program/escalation.js ../lib/storage/program-store.js ../lib/program/store-read.js ../bin/lead-scorecard.js

// The ADOPTED lane records a model. Tier: unit — pure functions only (no db, no port, no child process).
//
//   - an adopted lane's `model_choice` is non-empty: the session's actual model/route with
//     `source:'adopted'` — pinned here on the function the adopt path calls, and in
//     tests/program-ops.test.js through the real `program_adopt` door.
//   - an adopted lane running the delegate default is "not on the TL default" for the escalation
//     guard — pinned in the escalation block below, which drives escalation on it.
//   - replaying existing `{}` rows through the new writer produces non-empty choices — pinned
//     here on `planLaneModelBackfill` (the backfill's pure half) and on a real fixture STORE,
//     through `--write` against a temporary core.db below.
//
// The lane BRIEF carries the model it runs, in words — the brief tests later in this file. They live
// HERE rather than in a new file because tests/program-lane-create.test.js is at its file-size ceiling,
// and this file is the model-visibility home.
//
// The escalation and `--by tier` scorecard cases were folded in below from
// tests/program-lane-escalation.test.js and tests/lead-scorecard-by-tier.test.js — the test-file-count
// ratchet allows no new *.test.js file, so the cases moved here with their assertions unchanged and the
// requires/fixtures de-duplicated.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const Database = require('better-sqlite3');

const { adoptedModelChoice, recommendLaneModel, ADOPTED_SOURCE, ADOPTED_REASON, MODEL_UNKNOWN_REFUSAL } = require('../lib/program/lane-model');
const { renderLaneBrief, modelBriefLine } = require('../lib/program/lane-create');
const { createProgramStore } = require('../lib/storage/program-store');
const { needsModelChoice, planLaneModelBackfill, run: runBackfill } = require('../bin/lane-model-backfill');
const { startProgram } = require('../lib/program/program-ops');
const { getLane } = require('../lib/program/store-read');
const { escalateAtBoundary, escalateAfterReport, isOnTlDefault } = require('../lib/program/escalation');
const scorecard = require('../bin/lead-scorecard.js');
// The tree's own layout, never re-spelled (tools/lib-repo-layout.js#projectDirs): the directory name
// is resolved at run time, so a literal name would be stale across an export.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// Invented ids only (no real vendor route, host or user appears anywhere in this file).
const DELEGATE = Object.freeze({ model: 'model-alpha', route: 'portkey-example-route', lane: 'routed' });
const HEALTHY = () => ({ healthy: true });
const UNHEALTHY = () => ({ healthy: false });

/** The eligibility inputs an adopted `mechanical` lane gets (Q1..Q5 all satisfiable). */
function ruleArgs(extra = {}) {
  return {
    laneClass: 'mechanical',
    scopePaths: [],
    protectedPaths: [],
    rulings: [],
    delegateDefault: DELEGATE,
    routeHealth: HEALTHY,
    policy: {},
    ...extra,
  };
}

describe('adoptedModelChoice records what the session ACTUALLY runs', () => {
  test('a session on the delegate default is economy, with the rule\'s evidence and no refusal', () => {
    const choice = adoptedModelChoice(ruleArgs({ model: 'model-alpha', route: 'portkey-example-route' }));
    assert.equal(choice.tier, 'economy');
    assert.equal(choice.model, 'model-alpha');
    assert.equal(choice.route, 'portkey-example-route');
    assert.equal(choice.source, ADOPTED_SOURCE);
    assert.equal(choice.reason, ADOPTED_REASON);
    assert.deepEqual(choice.refusals, [], 'nothing was refused: the verdict the lane would have got is ALLOWED');
    assert.deepEqual(choice.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
    assert.deepEqual(choice.delegate_default, { model: 'model-alpha', lane: 'routed', route: 'portkey-example-route' });
  });

  test('a session on a different model is the default tier and names the rule\'s own refusal reason', () => {
    const choice = adoptedModelChoice(ruleArgs({ model: 'model-beta', route: 'portkey-int-other' }));
    assert.equal(choice.tier, 'default', 'a different model is not the delegate default');
    assert.equal(choice.model, 'model-beta', 'the ACTUAL model is still recorded — never blanked');
    assert.equal(choice.route, 'portkey-int-other');
    assert.equal(choice.source, ADOPTED_SOURCE);
  });

  test('a session on the delegate MODEL but a native/route-less launch is not economy (it must be reached through its route)', () => {
    const native = adoptedModelChoice(ruleArgs({ model: 'model-alpha', route: null }));
    assert.equal(native.tier, 'default', 'same model, no route: NOT "reached through its route"');
    assert.equal(native.route, null);
    assert.deepEqual(native.refusals, [], 'the rule\'s verdict is about the DELEGATE row, which is healthy — nothing was refused');
  });

  test('an unhealthy delegate route keeps the default tier with economy_route_unhealthy', () => {
    const choice = adoptedModelChoice(ruleArgs({ model: 'model-alpha', route: 'portkey-example-route', routeHealth: UNHEALTHY }));
    assert.equal(choice.tier, 'default');
    assert.deepEqual(choice.refusals, ['economy_route_unhealthy']);
  });

  test('a lane whose model could not be read records null + model_unknown — never a guess', () => {
    const choice = adoptedModelChoice(ruleArgs({ model: '', route: null }));
    assert.equal(choice.model, null, 'null, not a vendor, not the TL default, not a placeholder string');
    assert.equal(choice.route, null);
    assert.equal(choice.tier, 'default');
    assert.deepEqual(choice.refusals, [MODEL_UNKNOWN_REFUSAL]);
    assert.equal(choice.source, ADOPTED_SOURCE, 'the source still says adopted: CTM did not pick this model');
  });

  test('a DEFAULT-ONLY lane class records its own refusal, and the ACTUAL model still decides the tier', () => {
    const choice = adoptedModelChoice(ruleArgs({ laneClass: 'risky', model: 'model-alpha', route: 'portkey-example-route' }));
    assert.equal(choice.tier, 'economy', 'the lane really runs the delegate default — the tier says so');
    assert.deepEqual(choice.refusals, ['lane_class_default_only'], 'and the verdict it would have got rides beside it');
    // A class outside the set is still the old reason — the default-only one is the two named classes.
    const other = adoptedModelChoice(ruleArgs({ laneClass: 'owner_facing', model: 'model-beta', route: null }));
    assert.equal(other.tier, 'default');
    assert.deepEqual(other.refusals, ['lane_class_not_eligible']);
  });

  test('the module still names no vendor: every string here is CTM\'s own vocabulary', () => {
    const text = JSON.stringify(adoptedModelChoice(ruleArgs({ model: 'model-alpha', route: 'portkey-example-route' })));
    assert.equal(/deepseek|openai|anthropic|gpt-|claude-|sonnet|opus/i.test(text), false);
  });
});

describe('the backfill plan reads only `{}` rows and fills them through the same rule', () => {
  const choiceFor = (row) => ({
    harness: 'claude-code',
    modelChoice: adoptedModelChoice(ruleArgs({ model: row.ctm_session_id === 'sess-cheap' ? 'model-alpha' : 'model-beta', route: row.ctm_session_id === 'sess-cheap' ? 'portkey-example-route' : null })),
  });

  test('needsModelChoice is true exactly for a row that names no tier and no model', () => {
    assert.equal(needsModelChoice('{}'), true);
    assert.equal(needsModelChoice(''), true);
    assert.equal(needsModelChoice(null), true);
    assert.equal(needsModelChoice('not json'), true);
    assert.equal(needsModelChoice('{"tier":"default","model":"model-beta"}'), false);
    assert.equal(needsModelChoice('{"tier":"economy","model":"model-alpha"}'), false, 'a row with a model is never rewritten');
  });

  test('the plan fills every empty row with a non-empty choice and skips the rows that already have one', () => {
    const rows = [
      { ticket_id: 'lane_0000000000000001', program_id: 'prg_1', slug: 'lane-a', lane_class: 'mechanical', harness: 'claude-code', ctm_session_id: 'sess-cheap', model_choice_json: '{}' },
      { ticket_id: 'lane_0000000000000002', program_id: 'prg_1', slug: 'lane-b', lane_class: 'implementation', harness: 'claude-code', ctm_session_id: 'sess-other', model_choice_json: null },
      { ticket_id: 'lane_0000000000000003', program_id: 'prg_1', slug: 'lane-c', lane_class: 'risky', harness: 'claude-code', ctm_session_id: 'sess-c', model_choice_json: '{"tier":"default","model":"model-beta","route":null}' },
    ];
    const plan = planLaneModelBackfill(rows, { choiceFor });
    assert.deepEqual(plan.map((row) => row.ticket_id), ['lane_0000000000000001', 'lane_0000000000000002'], 'the recorded row is left alone');
    for (const row of plan) {
      assert.ok(row.model_choice.model, 'every planned row carries a non-empty model');
      assert.equal(row.model_choice.source, 'adopted');
    }
    assert.equal(plan[0].model_choice.tier, 'economy', 'the cheap session is recognised as the delegate default');
    assert.equal(plan[1].model_choice.tier, 'default');
  });

  test('an empty lane set plans nothing (a program store with no adopted lane is a no-op)', () => {
    assert.deepEqual(planLaneModelBackfill([], { choiceFor }), []);
    assert.throws(() => planLaneModelBackfill([], {}), /choiceFor is required/);
  });

  test('against a real fixture store: read-only says what it WOULD write, --write writes it, and re-running plans nothing', async () => {
    // A temporary core.db holding the store's own tables (v64-shaped via the store's ensureOnce) and
    // one adopted lane whose `model_choice_json` is exactly what the older adopt path wrote.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-model-backfill-'));
    const dbPath = path.join(dir, 'core.db');
    try {
      const db = new Database(dbPath);
      OPEN_DBS.push(db);
      db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')));
        CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider TEXT, model TEXT DEFAULT '', model_selected TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS session_lead_route (ctm_session_id TEXT PRIMARY KEY, agent TEXT, route_id TEXT, model TEXT);`);
      const store = createProgramStore({ getCoreDb: () => db });
      store.ensureOnce(db);
      store.mutate('programCreate', { id: 'prg_backfill', slug: 'sa-backfill', title: 'sa-backfill', emCtmSessionId: 'sess-em', charter: {}, createdAt: '2026-11-01T00:00:00.000Z' });
      // The session really runs a route: the lead-route row is the truth the adopt path reads.
      db.prepare('INSERT INTO session_lead_route (ctm_session_id, agent, route_id, model) VALUES (?, ?, ?, ?)')
        .run('sess-adopted', 'claude', 'portkey-example-route', 'model-alpha');
      store.mutate('programLaneCreate', {
        programId: 'prg_backfill', slug: 'lane-adopted', title: 'lane-adopted', laneClass: 'mechanical',
        whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: 'sess-adopted',
        harness: 'claude-code', modelChoiceJson: '{}', createdAt: '2026-11-01T00:00:00.000Z',
      });
      // Each run's output is captured on its own (the CLI is called in process — no child process).
      const capture = async (fn) => {
        const chunks = [];
        const realWrite = process.stdout.write;
        process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
        try { await fn(); } finally { process.stdout.write = realWrite; }
        return chunks.join('');
      };
      const planned = await capture(() => runBackfill(['--db', dbPath]));
      assert.match(planned, /read-only/, 'the default run writes nothing');
      assert.match(planned, /1 candidate\(s\) \(pass --write to apply\)/);
      assert.equal(JSON.parse(db.prepare("SELECT model_choice_json FROM program_lanes WHERE slug = 'lane-adopted'").get().model_choice_json).model, undefined,
        'the read-only run left the row exactly as it was');
      const written = await capture(() => runBackfill(['--db', dbPath, '--write']));
      assert.match(written, /\(WRITE\)/);
      const stored = JSON.parse(db.prepare("SELECT model_choice_json FROM program_lanes WHERE slug = 'lane-adopted'").get().model_choice_json);
      assert.equal(stored.model, 'model-alpha', 'the session\'s actual model, not a guess');
      assert.equal(stored.route, 'portkey-example-route');
      assert.equal(stored.source, 'adopted');
      assert.equal(stored.reason, 'adopted_session');
      assert.equal(stored.tier, 'default', 'no delegate default is readable from a bare store, so the rule refuses it');
      assert.deepEqual(stored.refusals, ['economy_default_unset'], 'the verdict it would have got, from the ONE rule');
      const summary = JSON.parse(await capture(() => runBackfill(['--db', dbPath, '--json'])));
      assert.equal(summary.candidates, 0, 'idempotent: the row now records a choice');
      assert.equal(summary.lanes, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- the brief's ONE `Model:` line ----------------------

// The vendor/gpt-shaped words no lane brief may ever carry (the tier is named in words, and the
// owner's pick is a stored preference — never a hardcoded family name). Scanned over the `Model:`
// line, which is the line under test; the harness token on the line above (`claude-code`) is CTM's own
// harness label, not a model family.
const VENDOR_RE = /deepseek|openai|anthropic|gpt-|sonnet|opus|gemini|llama|fable/i;

function briefFor(modelChoice) {
  return renderLaneBrief({
    program: { label: 'prog-brief-model', title: 'prog-brief-model' },
    laneSlug: 'lane-brief-model',
    ticketId: 'lane_0123456789abcdef',
    laneClass: 'mechanical',
    whySession: 'multi_wp',
    scopeMd: 'do the thing',
    sourceMd: 'the owner said so',
    rulings: [],
    modelChoice,
    harness: 'claude-code',
    machine: 'hub',
  });
}

describe('exactly one Model: line, in words', () => {
  test('an economy lane: model, route, tier in words and why', () => {
    const brief = briefFor({
      tier: 'economy', model: 'model-alpha', route: 'portkey-example-route', effort: null,
      reason: 'lane_class_economy_eligible', source: 'rule', signal: {}, refusals: [],
    });
    const lines = brief.split('\n').filter((line) => line.startsWith('Model: '));
    assert.equal(lines.length, 1, 'exactly one Model: line');
    assert.equal(lines[0], 'Model: model-alpha (portkey-example-route) · tier=delegate default · why=lane_class_economy_eligible');
    // The machine/harness line no longer carries a second, drifting model token.
    assert.match(brief, /^Machine: hub · harness: claude-code$/m);
    assert.equal(/· model: /.test(brief), false);
  });

  test('a lane on the TL default says so, and a route-less one prints `native`', () => {
    const line = briefFor({
      tier: 'default', model: 'model-tl-default', route: null, effort: 'high',
      reason: 'tl_staffing_default', source: 'rule', signal: {}, refusals: [],
    }).split('\n').filter((entry) => entry.startsWith('Model: '));
    assert.deepEqual(line, ['Model: model-tl-default (native) · tier=TL default · why=tl_staffing_default']);
  });

  test('a refusal rides the same line — the answer to "why is this lane on the other model?"', () => {
    const line = briefFor({
      tier: 'default', model: null, route: null, effort: null,
      reason: 'adopted_session', source: 'adopted', signal: {}, refusals: ['model_unknown'],
    }).split('\n').find((entry) => entry.startsWith('Model: '));
    assert.equal(line, 'Model: unknown (native) · tier=TL default · why=adopted_session · refusals=model_unknown');
  });

  test('the real create-path choice renders as one line (recommendLaneModel feeding the brief)', async () => {
    const deps = { getSetting: (key, def) => (key === 'staffing_defaults' ? { v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-default', effort: 'high' } }, placement: { prefer_not: [] }, set_by: [] } : def), listModelOptions: async () => [] };
    const args = {
      harness: 'claude-code', laneClass: 'mechanical', scopePaths: [`${CTM_DIR}/lib/program/report.js`], protectedPaths: [], rulings: [],
      delegateDefault: { model: 'model-alpha', route: 'portkey-example-route' }, routeHealth: () => ({ healthy: true }), policy: {},
    };
    // An `auto` create runs the TL default — the delegate line is reached
    // only by an EXPLICIT economy, which is what the second call asks for.
    const auto = await recommendLaneModel(args, deps);
    assert.equal(auto.tier, 'default');
    assert.equal(modelBriefLine(auto), 'Model: model-tl-default (native) · tier=TL default · why=tl_staffing_default');
    const economy = await recommendLaneModel({ ...args, modelTier: 'economy' }, deps);
    assert.equal(modelBriefLine(economy), 'Model: model-alpha (portkey-example-route) · tier=delegate default · why=lane_class_economy_eligible');
  });

  test('an ADOPTED lane\'s choice renders from adoptedModelChoice without a hand-built shape', () => {
    const choice = adoptedModelChoice(ruleArgs({ model: 'model-beta', route: null }));
    assert.equal(modelBriefLine(choice), 'Model: model-beta (native) · tier=TL default · why=adopted_session');
  });
});

describe('no vendor string in any rendered brief', () => {
  test('every shape the two writers produce is vendor-free, and the tier tokens are the two WORDS', () => {
    const cases = [
      { tier: 'economy', model: 'model-alpha', route: 'portkey-example-route', reason: 'lane_class_economy_eligible', refusals: [], source: 'rule' },
      { tier: 'default', model: 'model-tl-default', route: null, reason: 'tl_staffing_default', refusals: ['economy_route_native'], source: 'rule' },
      { tier: 'default', model: null, route: null, reason: 'adopted_session', refusals: ['model_unknown'], source: 'adopted' },
    ];
    for (const choice of cases) {
      const modelLine = briefFor(choice).split('\n').filter((line) => line.startsWith('Model: ')).join('\n');
      assert.equal(VENDOR_RE.test(modelLine), false, `brief for ${JSON.stringify(choice)} names a vendor`);
      assert.equal(VENDOR_RE.test(modelBriefLine(choice)), false);
    }
    assert.match(modelBriefLine({ tier: 'economy', model: 'model-alpha', route: 'r', reason: 'x' }), /tier=delegate default/);
    assert.match(modelBriefLine({ tier: 'default', model: 'model-alpha', route: 'r', reason: 'x' }), /tier=TL default/);
  });
});

// --- escalation GENERALISES (folded in from tests/program-lane-escalation.test.js) ---

// Tier: unit — an in-memory SQLite handle, no port, no child process, no process.env write.
//
//   - the guard is "not on the TL default", so an ADOPTED cheap lane is escalated on T1
//   - a lane already on the TL default is never escalated, and the verdict is still computed
//   - T2 stays reachable through a real `readLandingJob` (the readLandingJob fix is exercised)
//
// The lane's stored choice in every case is what the adopt path writes: `adoptedModelChoice`'s output,
// not a hand-built literal — the two halves are tested against each other rather than a fixture shape.

const AT = '2026-11-16T00:00:00.000Z';
// The TL staffing default for claude-code on this fixture box (an invented model id).
const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-default', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

function harness() {
  const { db, store } = openStore();
  return {
    db,
    store,
    deps: {
      db,
      mutate: store.mutate,
      staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def), listModelOptions: async () => [] },
      now: () => new Date(AT),
    },
  };
}

/** A program with ONE lane whose stored choice is what the adopt path would have written for that session. */
async function adoptedLaneWorld({ model = 'model-alpha', route = 'portkey-example-route', laneClass = 'mechanical' } = {}) {
  const w = harness();
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-esc-adopted' }, w.deps);
  const modelChoice = adoptedModelChoice({
    model, route, laneClass, scopePaths: [], protectedPaths: [], rulings: [],
    delegateDefault: DELEGATE, routeHealth: () => ({ healthy: true }), policy: {},
  });
  const lane = w.store.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-adopted', title: 'lane-adopted', laneClass,
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: 'sess-tl',
    harness: 'claude-code', modelChoiceJson: JSON.stringify(modelChoice), createdAt: AT,
  });
  return { ...w, programId: started.program_id, ticketId: lane.ticket_id, modelChoice };
}

function appendReport(store, ticketId, state, at) {
  return store.mutate('programReportAppend', { ticketId, ctmSessionId: 'sess-tl', state, summary: state, at });
}

test('an ADOPTED lane on the delegate default (tier economy) is escalated on T1 at the boundary', async () => {
  const w = await adoptedLaneWorld();
  assert.equal(w.modelChoice.tier, 'economy', 'the fixture is the adopted shape for a session on the delegate default');
  assert.equal(isOnTlDefault(getLane(w.db, w.ticketId), w.deps), false, 'it is NOT on the TL default (the escalation guard)');
  appendReport(w.store, w.ticketId, 'blocked', '2026-11-16T01:00:00.000Z');
  appendReport(w.store, w.ticketId, 'blocked', '2026-11-16T02:00:00.000Z');

  const switched = [];
  const result = await escalateAfterReport({ ticketId: w.ticketId }, {
    ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: true }; },
  });

  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T1');
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.tier, 'default');
  assert.equal(choice.model, 'model-tl-default', 'the TL staffing default');
  assert.equal(choice.source, 'escalation');
  assert.equal(choice.reason, 'T1');
  assert.equal(switched.length, 1, 'park + relaunch once, at the boundary — never mid-turn');
});

test('an adopted lane on ANOTHER model is escalated too — the guard is not the tier token', async () => {
  const w = await adoptedLaneWorld({ model: 'model-beta', route: 'portkey-int-other' });
  assert.equal(w.modelChoice.tier, 'default', 'a different model records the default tier');
  appendReport(w.store, w.ticketId, 'failed', '2026-11-16T01:00:00.000Z');
  appendReport(w.store, w.ticketId, 'failed', '2026-11-16T02:00:00.000Z');

  const result = await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: [{ state: 'failed' }, { state: 'failed' }], landingJobs: [], stallCount: 0 },
    w.deps,
  );
  assert.equal(result.escalated, true, 'a lane whose tier token is `default` but whose MODEL is not the TL default is rescued');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.source, 'escalation');
});

test('a lane already on the TL default is never escalated — and its verdict is still computed', async () => {
  const w = await adoptedLaneWorld({ model: 'model-tl-default', route: null });
  const lane = getLane(w.db, w.ticketId);
  assert.equal(isOnTlDefault(lane, w.deps), true);

  const switched = [];
  const result = await escalateAtBoundary(
    { lane, reports: [{ state: 'blocked' }, { state: 'blocked' }], landingJobs: [], stallCount: 0 },
    { ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: true }; } },
  );

  assert.equal(result.escalated, false);
  // The same-model refusal by name (it was `on_tl_default` before the refusal had a name) — the
  // escalation target IS the model this adopted lane already runs.
  assert.equal(result.reason, 'escalation_target_same_model');
  assert.equal(result.trigger, 'T1', 'the T1 verdict WAS computed for this lane ("the verdict is still computed")');
  assert.deepEqual(result.evidence, { states: ['blocked', 'blocked'] });
  assert.equal(switched.length, 0, 'nothing is switched');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.source, 'adopted', 'the recorded choice is untouched');
});

test('T2 stays reachable through a real readLandingJob over a real landing-jobs dir', async () => {
  const w = await adoptedLaneWorld();
  // A landing queue on disk, read by the SAME reader `lib/program/events-wiring.js` uses: the lane's
  // reports name two job ids, both settled `failed` on the SAME branch (the T2 trigger).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-escalation-landing-'));
  try {
    const branch = 'lane-adopted-abc123';
    for (const jobId of ['job_0000000000000001', 'job_0000000000000002']) {
      fs.writeFileSync(path.join(dir, jobId), JSON.stringify({
        id: jobId, state: 'failed', branch, timestamps: { failed: '2026-11-16T01:00:00.000Z' },
      }), 'utf8');
    }
    appendReport(w.store, w.ticketId, 'progress', '2026-11-16T00:30:00.000Z');
    w.store.mutate('programReportAppend', {
      ticketId: w.ticketId, ctmSessionId: 'sess-tl', state: 'blocked', summary: 'gate red',
      landingJobId: 'job_0000000000000001', at: '2026-11-16T01:30:00.000Z',
    });
    w.store.mutate('programReportAppend', {
      ticketId: w.ticketId, ctmSessionId: 'sess-tl', state: 'progress', summary: 'retrying',
      landingJobId: 'job_0000000000000002', at: '2026-11-16T02:30:00.000Z',
    });
    const readLandingJob = (jobId) => {
      const file = path.join(dir, String(jobId));
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    };

    // T1 cannot fire on these two reports (the two NEWEST are progress then blocked), so the trigger
    // this test reads is the landing-job path (`collectLaneJobs` -> the injected reader).
    const result = await escalateAfterReport({ ticketId: w.ticketId, readLandingJob }, w.deps);

    assert.equal(result.trigger, 'T2');
    assert.deepEqual(result.evidence, { branch, failures: 2 });
    assert.equal(result.escalated, true);
    assert.equal(getLane(w.db, w.ticketId).modelChoice.reason, 'T2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- `--by tier` (folded in from tests/lead-scorecard-by-tier.test.js) ------

// Tier: unit — in-process (no child process), everything on a SYNTHETIC fixture under os.tmpdir()
// (no in-tree writes). No real database is opened and no real session id is used.
//
//   - `--by tier` prints lanes (ended/landed), land rate, $ total, $ per landed lane and
//     escalations per tier, for the real program — pinned here on the fixture program.
//   - the numbers RECONCILE with a recomputation from the fixture's own rows ("against
//     a fixture, not a live DB") — an independent read of `usage_calls` / `ended_json` per lane.
//   - the report never prints a vendor-derived label — tiers only.

const SINCE = '2026-11-15T00:00:00.000Z';
const UNTIL = '2026-11-17T00:00:00.000Z';
const W0 = Date.parse(SINCE);
const HOUR = 3600e3;

// The window's calls, per lane session: { session, costMicros } — invented ids and invented costs.
const CALLS = Object.freeze([
  { session: 'sess-lane-1', costMicros: 300_000 }, // $0.30
  { session: 'sess-lane-2', costMicros: 200_000 }, // $0.20
  { session: 'sess-lane-3', costMicros: 100_000 }, // $0.10
  { session: 'sess-lane-5', costMicros: 400_000 }, // $0.40
]);

// The program's ENDED lanes. `tier` is the stored token; `refusals`/`source` ride along as the rule and
// adopt paths write them. Only lane-1's and lane-5's ends NAME a land (lane-5 through the settled job file below).
const LANES = Object.freeze([
  { ticket: 'lane_0000000000000001', laneClass: 'mechanical', session: 'sess-lane-1', choice: { tier: 'economy', model: 'model-alpha', route: 'portkey-example-route', source: 'rule', refusals: [] }, ended: { outcome: 'completed', reason: 'landed 0000000000 on main' } },
  { ticket: 'lane_0000000000000002', laneClass: 'mechanical', session: 'sess-lane-2', choice: { tier: 'economy', model: 'model-alpha', route: 'portkey-example-route', source: 'escalation', refusals: [] }, ended: { outcome: 'stopped', reason: 'superseded: already on main' } },
  { ticket: 'lane_0000000000000003', laneClass: 'implementation', session: 'sess-lane-3', choice: { tier: 'default', model: 'model-tl-default', route: null, source: 'rule', refusals: ['economy_route_native'] }, ended: { outcome: 'stopped', reason: 'blocked on an owner answer' } },
  { ticket: 'lane_0000000000000004', laneClass: 'fanout', session: null, choice: {}, ended: { outcome: 'dropped', reason: 'dropped by the EM' } },
  { ticket: 'lane_0000000000000005', laneClass: 'fanout', session: 'sess-lane-5', choice: { tier: 'default', model: 'model-tl-default', route: null, source: 'rule', refusals: [] }, ended: { outcome: 'completed', reason: 'handed in' } },
]);

/** The fixture tree: core.db (program rows), usage.db (calls) and a landing jobs dir. */
function buildFixture(root) {
  const dataDir = path.join(root, 'data');
  const landingDir = path.join(root, 'landing');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(landingDir, { recursive: true });

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(`CREATE TABLE program_lanes (
    ticket_id TEXT PRIMARY KEY, program_id TEXT, lane_class TEXT, model_choice_json TEXT,
    ended_json TEXT, ctm_session_id TEXT, created_at TEXT)`);
  const insertLane = core.prepare('INSERT INTO program_lanes (ticket_id, program_id, lane_class, model_choice_json, ended_json, ctm_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const lane of LANES) {
    insertLane.run(lane.ticket, 'prg_fixture', lane.laneClass, JSON.stringify(lane.choice), JSON.stringify(lane.ended), lane.session, '2026-11-15T00:00:00.000Z');
  }
  core.close();

  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec('CREATE TABLE usage_calls (call_key TEXT, session_id TEXT, ts INTEGER, cost_micros INTEGER)');
  const insertCall = usage.prepare('INSERT INTO usage_calls (call_key, session_id, ts, cost_micros) VALUES (?, ?, ?, ?)');
  CALLS.forEach((call, index) => insertCall.run(`call_${index}`, call.session, W0 + HOUR, call.costMicros));
  usage.close();

  // One SETTLED landing job for lane-5's session: the second half of the scorecard's "landed" rule.
  fs.writeFileSync(path.join(landingDir, 'job_0000000000000001.json'), JSON.stringify({
    id: 'job_0000000000000001', state: 'landed', changedPaths: ['a.js'],
    submittedBy: { session: 'sess-lane-5' }, timestamps: { landed: '2026-11-16T00:00:00.000Z' },
  }), 'utf8');
  return { root, dataDir, landingDir };
}

function argsFor(tree, extra = []) {
  return scorecard.parseArgs(['--since', SINCE, '--until', UNTIL, '--data-dir', tree.dataDir, '--landing-dir', tree.landingDir, '--by', 'tier', ...extra]);
}

/** The row of one tier (or one tier x class) in the table, or a clear failure. */
function rowOf(rows, tier, laneClass = null) {
  const row = rows.find((entry) => entry.tier === tier && (laneClass === null || entry.lane_class === laneClass));
  assert.ok(row, `no row for tier ${tier}${laneClass ? ` class ${laneClass}` : ''}`);
  return row;
}

test('--by tier reports lanes, landed, land rate, $ total, $ per landed lane and escalations per tier', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-scorecard-tier-'));
  try {
    const tree = buildFixture(root);
    const run = await scorecard.runScorecard(argsFor(tree));
    try {
      const table = run.result.tier_table;
      assert.equal(table.available, true);
      assert.deepEqual(table.rows.map((row) => row.tier).sort(), ['default', 'economy', 'unknown']);

      const economy = rowOf(table.rows, 'economy');
      assert.equal(economy.lanes_ended, 2);
      assert.equal(economy.landed, 1, 'only the end reason that NAMES a land counts');
      assert.equal(economy.land_rate, 0.5);
      assert.equal(economy.cost_usd, 0.5, 'usage_calls cost_micros for the lane sessions, joined by ctm_session_id');
      assert.equal(economy.cost_per_landed_usd, 0.5);
      assert.equal(economy.escalations, 1);

      const dflt = rowOf(table.rows, 'default');
      assert.equal(dflt.lanes_ended, 2);
      assert.equal(dflt.landed, 1, 'lane-5 lands through the SETTLED landing job, not its end reason');
      assert.equal(dflt.land_rate, 0.5);
      assert.equal(dflt.cost_usd, 0.5, '$0.10 (lane-3) + $0.40 (lane-5)');
      assert.equal(dflt.cost_per_landed_usd, 0.5);
      assert.equal(dflt.escalations, 0);

      const unknown = rowOf(table.rows, 'unknown');
      assert.equal(unknown.lanes_ended, 1, 'a lane with no recorded choice is UNKNOWN, never "default"');
      assert.equal(unknown.landed, 0);
      assert.equal(unknown.land_rate, 0);
      assert.equal(unknown.cost_per_landed_usd, null, 'n/a, never a fabricated 0');

      // The (tier x lane_class) view says the same thing for the classes it splits.
      assert.equal(rowOf(table.by_class, 'economy', 'mechanical').lanes_ended, 2);
      assert.equal(rowOf(table.by_class, 'default', 'implementation').cost_usd, 0.1);
      assert.equal(rowOf(table.by_class, 'default', 'fanout').landed, 1);
      assert.equal(rowOf(table.by_class, 'unknown', 'fanout').lanes_ended, 1);
    } finally {
      run.usageDb.close();
      run.coreDb.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the numbers reconcile with an independent recomputation from the fixture rows (±0.5%)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-scorecard-tier-'));
  try {
    const tree = buildFixture(root);
    const run = await scorecard.runScorecard(argsFor(tree));
    try {
      const usage = new DatabaseSync(path.join(tree.dataDir, 'usage.db'), { readOnly: true });
      const costBySession = new Map();
      for (const call of usage.prepare('SELECT session_id, cost_micros FROM usage_calls').all()) {
        costBySession.set(String(call.session_id), (costBySession.get(String(call.session_id)) || 0) + Number(call.cost_micros));
      }
      usage.close();
      const settled = new Set(['sess-lane-5']); // the landed job file's submittedBy.session

      const expected = new Map();
      for (const lane of LANES) {
        const tier = lane.choice.tier || 'unknown';
        if (!expected.has(tier)) expected.set(tier, { lanes: 0, landed: 0, micros: 0, escalations: 0 });
        const bucket = expected.get(tier);
        const landed = /landed|land\(|\b[0-9a-f]{7,40}\b/i.test(lane.ended.reason) || (lane.session && settled.has(lane.session));
        bucket.lanes += 1;
        if (landed) bucket.landed += 1;
        bucket.micros += costBySession.get(lane.session) || 0;
        if (lane.choice.source === 'escalation') bucket.escalations += 1;
      }
      // The MONEY reconciles to within 0.5% (the scorecard's own tolerance), and the counts reconcile exactly.
      for (const row of run.result.tier_table.rows) {
        const want = expected.get(row.tier);
        assert.ok(want, `the recomputation knows tier ${row.tier}`);
        assert.equal(row.lanes_ended, want.lanes);
        assert.equal(row.landed, want.landed);
        assert.equal(row.escalations, want.escalations);
        const wantUsd = want.micros / 1e6;
        const drift = wantUsd === 0 ? Math.abs(row.cost_usd) : Math.abs(row.cost_usd - wantUsd) / wantUsd;
        assert.ok(drift <= 0.005, `tier ${row.tier}: $${row.cost_usd} vs recomputed $${wantUsd} (${(drift * 100).toFixed(3)}% > 0.5%)`);
      }
    } finally {
      run.usageDb.close();
      run.coreDb.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the rendered report names tiers only — no vendor and no model id', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-scorecard-tier-'));
  try {
    const tree = buildFixture(root);
    const run = await scorecard.runScorecard(argsFor(tree));
    try {
      const text = scorecard.renderTierTable(run.result.tier_table).join('\n');
      assert.match(text, /model tier \(ENDED program lanes/);
      assert.match(text, /economy/);
      assert.match(text, /unknown/);
      // Neither the stored model ids nor any vendor family reaches the tier table.
      assert.equal(/model-alpha|model-tl-default|deepseek|openai|anthropic|gpt-|sonnet|opus/i.test(text), false);
      // …and the whole report's tier section is clean too.
      const whole = scorecard.renderText(run.result);
      const tierSection = whole.slice(whole.indexOf('model tier (ENDED program lanes'));
      assert.equal(/model-alpha|model-tl-default|deepseek|openai|anthropic|gpt-/i.test(tierSection), false);
    } finally {
      run.usageDb.close();
      run.coreDb.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
