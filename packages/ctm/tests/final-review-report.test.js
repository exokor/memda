'use strict';

// @test-inputs: ../bin/final-review-report.js ../lib/lane-review/report.js ../lib/lane-review/store.js ../lib/lane-review/constants.js ../lib/lane-review/work-type-report.js ../lib/program/lane-marker.js ../lib/lane-policy/cell-report.js ../lib/lane-policy/role-pair.js ../lib/lane-policy/lead-policy.js

// The read-only final-review report CLI and its PURE aggregation.
//
// Tier: unit. No port, no child process, no live DB, no in-tree write. The fixture is two
// node:sqlite files (core.db, usage.db) built in a fresh mkdtemp directory and removed in `after`; the
// CLI is driven IN-PROCESS (`main([...], {out})`), so no process is spawned. The tables are created with
// ONLY the columns the report reads — the CLI's readers are tolerant by design (a missing column reads as
// NULL), which is exactly the pre-migration case they exist for.
//
// 3 lanes — approve first round; rc→approve; rc→rc→T4→approve — with hand-computed rounds,
// catches, escalations and cost.
// Review cost split per generation, and the generations sum to the session total.
// The handles are read-only — a write attempt throws.
// Settle→request gap percentiles are printed in text and carried in JSON.
// Plus the no-policy economy flag and the warm_hit_ratio field.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const cli = require('../bin/final-review-report.js');
const { buildFinalReviewReport } = require('../lib/lane-review/report');
const wt = require('../lib/lane-review/work-type-report');
// The pure (pair_key, cell) aggregation, and the two pieces of math it must agree with.
const cellReport = require('../lib/lane-policy/cell-report');
const { pairKeyOf } = require('../lib/lane-policy/role-pair');
const { clopperPearson, BREAKEVEN_DEFAULT } = require('../lib/lane-policy/lead-policy');

const DIRS = [];
after(() => {
  for (const dir of DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a temp dir that is already gone */ }
  }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frv-report-'));
  DIRS.push(dir);
  return dir;
}

/** A capture sink: `main` writes into it, so the CLI runs in-process with no stdout noise. */
function sink() {
  const chunks = [];
  return { write: (text) => { chunks.push(String(text)); return true; }, text: () => chunks.join('') };
}

/**
 * Build the two fixture DBs. `times` are ISO strings; `spec` is the whole hand-built world.
 * @param {{lanes:Array, reviews:Array, usage:Array, generations:Array}} spec
 * @returns {string} the data dir so the CLI can be pointed at it with `--data-dir`
 */
function buildFixture(spec) {
  const dir = tempDir();
  const core = new DatabaseSync(path.join(dir, 'core.db'));
  core.exec(`
    CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT, slug TEXT, title TEXT,
      lane_class TEXT, ctm_session_id TEXT, repo_root TEXT, model_choice_json TEXT);
    CREATE TABLE lane_final_reviews (id TEXT PRIMARY KEY, ticket_id TEXT, round INTEGER, head TEXT, state TEXT,
      verdict TEXT, worker_ctm_session_id TEXT, worker_generation INTEGER, reviewer_mode TEXT,
      reviewer_model TEXT, confidence INTEGER, escalated_trigger TEXT, requested_at TEXT, settled_at TEXT);
    CREATE TABLE lane_review_findings (review_id TEXT, finding_id TEXT, status TEXT, severity TEXT, file TEXT, line INTEGER, text TEXT);
    CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, generation INTEGER, created_at TEXT,
      terminal_at TEXT, runtime_json TEXT);
  `);
  const insLane = core.prepare('INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, ctm_session_id, repo_root, model_choice_json) VALUES (?,?,?,?,?,?,?,?)');
  for (const lane of spec.lanes) {
    insLane.run(lane.ticket_id, lane.program_id || 'prg_one', lane.slug || '', lane.title || '', lane.lane_class || 'implementation',
      lane.ctm_session_id || null, lane.repo_root || '', lane.model_choice_json === undefined ? null : lane.model_choice_json);
  }
  const insReview = core.prepare(`INSERT INTO lane_final_reviews (id, ticket_id, round, head, state, verdict,
    worker_ctm_session_id, worker_generation, reviewer_mode, reviewer_model, confidence, escalated_trigger, requested_at, settled_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of spec.reviews) {
    insReview.run(r.id, r.ticket_id, r.round, r.head, r.state, r.verdict || null, r.worker_ctm_session_id || null,
      r.worker_generation || null, r.reviewer_mode || null, r.reviewer_model || 'opus', r.confidence || null,
      r.escalated_trigger || null, r.requested_at, r.settled_at || null);
  }
  const insFinding = core.prepare('INSERT INTO lane_review_findings (review_id, finding_id, status, severity, file, line, text) VALUES (?,?,?,?,?,?,?)');
  for (const f of (spec.findings || [])) insFinding.run(f.review_id, f.finding_id, f.status, f.severity || 'blocking', f.file || null, f.line || null, f.text || 'x');
  const insGen = core.prepare('INSERT INTO worker_sessions (ctm_session_id, generation, created_at, terminal_at, runtime_json) VALUES (?,?,?,?,?)');
  for (const g of spec.workerSessions || []) insGen.run(g.ctm_session_id, g.generation || 1, g.created_at || '', g.terminal_at || '', g.runtime_json || '{}');
  core.close();

  const usage = new DatabaseSync(path.join(dir, 'usage.db'));
  usage.exec(`CREATE TABLE usage_calls (call_key TEXT PRIMARY KEY, session_id TEXT, ts INTEGER, model TEXT,
    input INTEGER, output INTEGER, cache_read INTEGER, cache_write_5m INTEGER, cache_write_1h INTEGER, cost_micros INTEGER)`);
  const insCall = usage.prepare('INSERT INTO usage_calls (call_key, session_id, ts, model, input, output, cache_read, cache_write_5m, cache_write_1h, cost_micros) VALUES (?,?,?,?,?,?,?,?,?,?)');
  spec.usage.forEach((c, i) => insCall.run(`k${i}`, c.session_id, c.ts, c.model || 'opus', c.input || 0, c.output || 0,
    c.cache_read || 0, c.cache_write_5m || 0, c.cache_write_1h || 0, c.cost_micros || 0));
  usage.close();
  return dir;
}

const base = Date.parse('2027-01-01T00:00:00.000Z');
const at = (minutes) => new Date(base + minutes * 60_000).toISOString();
const ms = (minutes) => base + minutes * 60_000;

/* ------------------------------------------------------------------ *
 * Fixture: 3 lanes (approve | rc→approve | rc→rc→T4→approve)
 * ------------------------------------------------------------------ */

function reportSpec() {
  return {
    lanes: [
      { ticket_id: 'lane-one', slug: 'one', ctm_session_id: 'lead1' },
      { ticket_id: 'lane-two', slug: 'two', ctm_session_id: 'lead2' },
      { ticket_id: 'lane-three', slug: 'three', ctm_session_id: 'lead3' },
    ],
    reviews: [
      // L1: approve in round 1.
      { id: 'r1', ticket_id: 'lane-one', round: 1, head: 'h1a', state: 'done', verdict: 'approve', worker_ctm_session_id: 'rv1', worker_generation: 1, reviewer_mode: 'fresh', requested_at: at(0), settled_at: at(5) },
      // L2: rc → approve (a confirmed catch).
      { id: 'r2', ticket_id: 'lane-two', round: 1, head: 'h2a', state: 'done', verdict: 'request_changes', worker_ctm_session_id: 'rv2', worker_generation: 1, reviewer_mode: 'fresh', requested_at: at(60), settled_at: at(65) },
      { id: 'r3', ticket_id: 'lane-two', round: 2, head: 'h2b', state: 'done', verdict: 'approve', worker_ctm_session_id: 'rv2', worker_generation: 2, reviewer_mode: 'warm', requested_at: at(75), settled_at: at(80) },
      // L3: rc → rc → rc(T4) → approve (3 confirmed catches, 1 escalation at round 3).
      { id: 'r4', ticket_id: 'lane-three', round: 1, head: 'h3a', state: 'done', verdict: 'request_changes', worker_ctm_session_id: 'rv3', worker_generation: 1, reviewer_mode: 'fresh', requested_at: at(120), settled_at: at(125) },
      { id: 'r5', ticket_id: 'lane-three', round: 2, head: 'h3b', state: 'done', verdict: 'request_changes', worker_ctm_session_id: 'rv3', worker_generation: 2, reviewer_mode: 'warm', requested_at: at(135), settled_at: at(140) },
      { id: 'r6', ticket_id: 'lane-three', round: 3, head: 'h3c', state: 'done', verdict: 'request_changes', worker_ctm_session_id: 'rv3', worker_generation: 3, reviewer_mode: 'warm', escalated_trigger: 'T4', requested_at: at(150), settled_at: at(155) },
      { id: 'r7', ticket_id: 'lane-three', round: 4, head: 'h3d', state: 'done', verdict: 'approve', worker_ctm_session_id: 'rv3', worker_generation: 4, reviewer_mode: 'warm', requested_at: at(175), settled_at: at(180) },
    ],
    findings: [
      { review_id: 'r2', finding_id: 'F1-1', status: 'blocking' }, // severity column; status here is the finding status
      { review_id: 'r4', finding_id: 'F1-1', status: 'new' },
      { review_id: 'r5', finding_id: 'F1-1', status: 'fixed' },
    ],
    usage: [
      // reviewer sessions (the report keys on the reviews' worker_ctm_session_id)
      { session_id: 'rv1', ts: ms(0), cost_micros: 100000 },
      { session_id: 'rv2', ts: ms(60), cost_micros: 200000, input: 10000, cache_read: 0 },
      { session_id: 'rv2', ts: ms(75), cost_micros: 300000, input: 400, cache_read: 9600 },
      { session_id: 'rv3', ts: ms(120), cost_micros: 400000, input: 20000, cache_read: 0 },
      { session_id: 'rv3', ts: ms(135), cost_micros: 500000, input: 800, cache_read: 19200 },
      { session_id: 'rv3', ts: ms(150), cost_micros: 600000, input: 800, cache_read: 19200 },
      { session_id: 'rv3', ts: ms(175), cost_micros: 700000, input: 800, cache_read: 19200 },
      // lead sessions (one call each; before/after split is exercised in its own test)
      { session_id: 'lead1', ts: ms(1), cost_micros: 10000, model: 'lead-model' },
      { session_id: 'lead2', ts: ms(61), cost_micros: 10000, model: 'lead-model' },
      { session_id: 'lead3', ts: ms(121), cost_micros: 10000, model: 'lead-model' },
    ],
    workerSessions: [
      { ctm_session_id: 'rv1', generation: 1, terminal_at: at(5) },
      { ctm_session_id: 'rv2', generation: 2, terminal_at: at(80), runtime_json: JSON.stringify({ generations: [{ generation: 1, terminalAt: at(65) }] }) },
      { ctm_session_id: 'rv3', generation: 4, terminal_at: at(180), runtime_json: JSON.stringify({ generations: [{ generation: 1, terminalAt: at(125) }, { generation: 2, terminalAt: at(140) }, { generation: 3, terminalAt: at(155) }] }) },
    ],
  };
}

test('3 lanes give hand-computed rounds, catches, escalations and cost (--json)', () => {
  const dir = buildFixture(reportSpec());
  const out = sink();
  const code = cli.main(['--data-dir', dir, '--json'], { out });
  assert.equal(code, 0);
  const report = JSON.parse(out.text());

  // rounds: 1 + 2 + 4
  assert.equal(report.totals.lanes, 3);
  assert.equal(report.totals.review_count, 7);
  assert.equal(report.lanes[0].rounds, 1);
  assert.equal(report.lanes[1].rounds, 2);
  assert.equal(report.lanes[2].rounds, 4);
  assert.deepEqual(report.lanes[1].verdicts, ['request_changes', 'approve']);
  assert.deepEqual(report.lanes[2].verdicts, ['request_changes', 'request_changes', 'request_changes', 'approve']);

  // catches (on heads): L1 0, L2 1 (rc@h2a answered by approve@h2b), L3 3 (each rc answered by the later approve@h3d)
  assert.equal(report.totals.confirmed_catches, 4);

  // escalations: only L3 carried a trigger, at round 3
  assert.equal(report.totals.escalations, 1);
  assert.deepEqual(report.lanes[2].escalated, { trigger: 'T4', round: 3 });
  assert.equal(report.lanes[0].escalated, null);

  // cost: review 100k+200k+300k+400k+500k+600k+700k = 2,800,000 micros = $2.80; lead 3×10k = $0.03
  assert.equal(report.totals.review_cost_usd, 2.8);
  assert.equal(report.totals.lead_cost_usd, 0.03);
  assert.equal(report.totals.total_cost_usd, 2.83);
  // landed lanes: none marked → cost per landed lane is null (nothing to divide by), stated not fabricated
  assert.equal(report.totals.landed_lanes, 0);
  assert.equal(report.totals.cost_per_landed_lane_usd, null);
  assert.equal(report.lanes[0].landed, 'unknown');
});

test('the text rendering carries the same rounds, escalations and gap percentiles', () => {
  const dir = buildFixture(reportSpec());
  const out = sink();
  assert.equal(cli.main(['--data-dir', dir], { out }), 0);
  const text = out.text();
  assert.match(text, /rounds 4 · verdicts \[request_changes request_changes request_changes approve\]/);
  assert.match(text, /escalated: T4 @ round 3/);
  // The percentiles are PRINTED, not only in JSON.
  assert.match(text, /settle_to_request_gap_ms p50 600000 · p90 1200000 · max 1200000 \(n 4\)/);
  // the economy flag line is always present
  assert.match(text, /economy lanes with no review policy: none/);
});

test('gap percentiles are in the JSON too (nearest-rank over the 4 measured gaps)', () => {
  const dir = buildFixture(reportSpec());
  const out = sink();
  cli.main(['--data-dir', dir, '--json'], { out });
  const report = JSON.parse(out.text());
  // gaps: L2 r1→r2 = 10m; L3 r1→r2 = 10m, r2→r3 = 10m, r3→r4 = 20m
  assert.deepEqual(report.totals.settle_to_request_gap_ms, { p50: 600000, p90: 1200000, max: 1200000, n: 4 });
});

test('review cost is split per generation, and the generations sum to the session total', () => {
  const dir = buildFixture(reportSpec());
  const out = sink();
  cli.main(['--data-dir', dir, '--json'], { out });
  const report = JSON.parse(out.text());

  const laneTwo = report.lanes.find((lane) => lane.ticket_id === 'lane-two');
  assert.deepEqual(
    laneTwo.review_cost.by_generation.map((bucket) => ({ session_id: bucket.session_id, generation: bucket.generation, usd: bucket.usd })),
    [{ session_id: 'rv2', generation: 1, usd: 0.2 }, { session_id: 'rv2', generation: 2, usd: 0.3 }],
  );
  // the two generations sum to the reviewer session's own total ($0.50)
  const sum = laneTwo.review_cost.by_generation.reduce((acc, bucket) => acc + bucket.usd, 0);
  assert.equal(Math.round(sum * 1e6) / 1e6, laneTwo.review_cost.total_usd);
  assert.equal(laneTwo.review_cost.total_usd, 0.5);

  const laneThree = report.lanes.find((lane) => lane.ticket_id === 'lane-three');
  assert.equal(laneThree.review_cost.by_generation.length, 4);
  const sum3 = laneThree.review_cost.by_generation.reduce((acc, bucket) => acc + bucket.usd, 0);
  assert.equal(Math.round(sum3 * 1e6) / 1e6, laneThree.review_cost.total_usd);
  assert.equal(laneThree.review_cost.total_usd, 2.2);
});

test('warm_hit_ratio — cache_read over the previous call context after a ≥2-min silence', () => {
  const dir = buildFixture(reportSpec());
  const out = sink();
  cli.main(['--data-dir', dir, '--json'], { out });
  const report = JSON.parse(out.text());
  // four resumed generations, each a full-context read of its predecessor (9600/10000 = 19200/20000 = 0.96)
  assert.equal(report.totals.warm_hit_samples, 4);
  assert.equal(report.totals.warm_hit_ratio, 0.96);
});

test('the fixture handles are read-only — a write through the report handle throws', () => {
  const dir = buildFixture(reportSpec());
  const handle = cli.openReadOnlyDb(path.join(dir, 'core.db'));
  try {
    assert.throws(() => handle.exec('CREATE TABLE should_not_exist (a INTEGER)'), /readonly|read-only|attempt to write/i);
    assert.throws(() => handle.prepare('INSERT INTO program_lanes (ticket_id) VALUES (?)').run('nope'), /readonly|read-only|attempt to write/i);
  } finally {
    handle.close();
  }
});

test('an economy lane with no review policy is flagged; one with a review row is not', () => {
  const dir = buildFixture({
    lanes: [
      { ticket_id: 'econ-bare', slug: 'bare', ctm_session_id: 'leadA', model_choice_json: JSON.stringify({ tier: 'economy' }) },
      { ticket_id: 'econ-reviewed', slug: 'reviewed', ctm_session_id: 'leadB', model_choice_json: JSON.stringify({ tier: 'economy' }) },
      { ticket_id: 'tl-bare', slug: 'tl', ctm_session_id: 'leadC', model_choice_json: JSON.stringify({ tier: 'default' }) },
    ],
    reviews: [
      { id: 'x1', ticket_id: 'econ-reviewed', round: 1, head: 'ha', state: 'done', verdict: 'approve', worker_ctm_session_id: 'rvX', worker_generation: 1, reviewer_mode: 'fresh', requested_at: at(0), settled_at: at(5) },
    ],
    usage: [],
    workerSessions: [],
  });
  const out = sink();
  cli.main(['--data-dir', dir, '--json'], { out });
  const report = JSON.parse(out.text());
  // econ-bare: economy, no policy, no reviews → flagged. econ-reviewed: economy but has a review row → not.
  assert.deepEqual(report.no_policy_economy_lanes, ['econ-bare']);
  const reviewed = report.lanes.find((lane) => lane.ticket_id === 'econ-reviewed');
  assert.equal(reviewed.review_policy, 'final');
});

test('--program filters the lanes; --since drops reviews before the instant', () => {
  const dir = buildFixture({
    lanes: [
      { ticket_id: 'lane-a', program_id: 'prg_one', slug: 'a', ctm_session_id: 'la' },
      { ticket_id: 'lane-b', program_id: 'prg_two', slug: 'b', ctm_session_id: 'lb' },
    ],
    reviews: [
      { id: 'a1', ticket_id: 'lane-a', round: 1, head: 'ha', state: 'done', verdict: 'approve', worker_ctm_session_id: 'rva', worker_generation: 1, reviewer_mode: 'fresh', requested_at: at(0), settled_at: at(1) },
      { id: 'b1', ticket_id: 'lane-b', round: 1, head: 'hb', state: 'done', verdict: 'approve', worker_ctm_session_id: 'rvb', worker_generation: 1, reviewer_mode: 'fresh', requested_at: at(0), settled_at: at(1) },
    ],
    usage: [], workerSessions: [],
  });
  const outOne = sink();
  cli.main(['--data-dir', dir, '--program', 'prg_two', '--json'], { out: outOne });
  const report = JSON.parse(outOne.text());
  assert.deepEqual(report.lanes.map((lane) => lane.ticket_id), ['lane-b']);

  const outSince = sink();
  cli.main(['--data-dir', dir, '--since', at(1000), '--json'], { out: outSince });
  const filtered = JSON.parse(outSince.text());
  assert.equal(filtered.lanes.length, 0, 'every review predates --since');
});

test('parseArgs: --json / valued options / unknown option', () => {
  assert.deepEqual(cli.parseArgs(['--program', 'p', '--since', 'S', '--json', '--data-dir', 'D']),
    { program: 'p', since: 'S', dataDir: 'D', json: true, help: false, byWorkType: false, byCell: false, lanesJson: null, workTypeMap: null, repo: null, landingRoot: null });
  assert.equal(cli.parseArgs(['--by-cell']).byCell, true);
  assert.throws(() => cli.parseArgs(['--nope']), cli.UsageError);
  assert.throws(() => cli.parseArgs(['--program']), cli.UsageError);
});

test('the aggregation is pure: no db needed, missing tables read as empty', () => {
  const report = buildFinalReviewReport({ programId: 'p', lanes: [], reviews: [], usage: [], generations: [] });
  assert.equal(report.totals.lanes, 0);
  assert.equal(report.totals.warm_hit_ratio, null);
  assert.deepEqual(report.no_policy_economy_lanes, []);
});

test('a missing data dir prints an empty report and exits 0 (never a throw)', () => {
  const out = sink();
  const code = cli.main(['--data-dir', path.join(os.tmpdir(), 'frv-does-not-exist-xyz')], { out });
  assert.equal(code, 0);
  assert.match(out.text(), /final-review report/);
});

test('landed: the pure aggregation turns a landing-job reading into `landed` and a cost/landed_lane', () => {
  const report = buildFinalReviewReport({
    programId: 'p',
    lanes: [{ ticketId: 'l1', slug: 's', laneClass: 'implementation', ctmSessionId: 'lead1' }],
    reviews: [{ id: 'r', ticketId: 'l1', round: 1, head: 'h', state: 'done', verdict: 'approve', workerCtmSessionId: 'rv', workerGeneration: 1, requestedAt: at(0), settledAt: at(5) }],
    usage: [{ sessionId: 'rv', ts: ms(0), costMicros: 1_000_000 }, { sessionId: 'lead1', ts: ms(1), costMicros: 1_000_000 }],
    generations: [],
    landedByTicket: { l1: 'landed' },
  });
  assert.equal(report.lanes[0].landed, 'landed');
  assert.equal(report.totals.landed_lanes, 1);
  assert.equal(report.totals.cost_per_landed_lane_usd, 2);
});

test('readLandedByTicket: a lane with no repo root is absent (the report then says unknown)', () => {
  const dir = buildFixture({
    lanes: [{ ticket_id: 'l1', slug: 's', ctm_session_id: 'lead1', repo_root: '' }],
    reviews: [], usage: [], workerSessions: [],
  });
  const core = cli.openReadOnlyDb(path.join(dir, 'core.db'));
  try {
    assert.deepEqual(cli.readLandedByTicket(core, [{ ticketId: 'l1', repoRoot: '' }]), {});
  } finally {
    core.close();
  }
});

/* ------------------------------------------------------------------ *
 * Work-type report
 * ------------------------------------------------------------------ */

const day = 86_400_000;
const landSha = 'a1'.repeat(20); // 40-hex
const otherSha = 'b2'.repeat(20);
const baseDay = Date.parse('2027-03-01T00:00:00.000Z');
const wtAt = (days) => new Date(baseDay + days * day).toISOString();

/** Write a JSON file into a fresh temp dir and return its path. */
function writeJsonFile(name, value) {
  const dir = tempDir();
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
  return file;
}

/**
 * The fixture: 12 lanes across 4 work types, of which t1/b1/f1 are protected (they ALSO count in
 * their own work-type rows). Hand-computed counts per row + TOTAL + S12.
 */
function lanesRecordShape() {
  return [
    { slug: 't1', ticketId: 'tk-t1', workType: 'tooling', protected: true, landed: true, reviews: 2, realCatches: 1, escapes: 0, observedDays: 10, reviewUsd: 0.5, escalatedOpus: true },
    { slug: 't2', ticketId: 'tk-t2', workType: 'tooling', protected: false, landed: true, reviews: 1, realCatches: 0, escapes: 0, observedDays: 3, reviewUsd: 0.3, escalatedOpus: false },
    { slug: 't3', ticketId: 'tk-t3', workType: 'tooling', protected: false, landed: true, reviews: 3, realCatches: 2, escapes: 1, observedDays: 8, reviewUsd: 0.9, escalatedOpus: false },
    { slug: 't4', ticketId: 'tk-t4', workType: 'tooling', protected: false, landed: true, reviews: 1, realCatches: 1, escapes: 0, observedDays: null, reviewUsd: 0.4, escalatedOpus: false },
    { slug: 't5', ticketId: 'tk-t5', workType: 'tooling', protected: false, landed: true, reviews: 1, realCatches: 0, escapes: 0, observedDays: 2, reviewUsd: 0.2, escalatedOpus: false },
    { slug: 'f1', ticketId: 'tk-f1', workType: 'feature', protected: true, landed: true, reviews: 2, realCatches: 1, escapes: 0, observedDays: 0, reviewUsd: 0.4, escalatedOpus: false },
    { slug: 'f2', ticketId: 'tk-f2', workType: 'feature', protected: false, landed: true, reviews: 1, realCatches: 0, escapes: 0, observedDays: null, reviewUsd: 0.2, escalatedOpus: false },
    { slug: 'b1', ticketId: 'tk-b1', workType: 'burndown', protected: true, landed: true, reviews: 5, realCatches: 0, escapes: 0, observedDays: 0, reviewUsd: 0.8, escalatedOpus: false },
    { slug: 'b2', ticketId: 'tk-b2', workType: 'burndown', protected: false, landed: true, reviews: 5, realCatches: 0, escapes: 0, observedDays: 0, reviewUsd: 0.8, escalatedOpus: false },
    { slug: 'b3', ticketId: 'tk-b3', workType: 'burndown', protected: false, landed: true, reviews: 5, realCatches: 0, escapes: 0, observedDays: 0, reviewUsd: 0.8, escalatedOpus: false },
    { slug: 'd1', ticketId: 'tk-d1', workType: 'docs', protected: false, landed: true, reviews: 0, realCatches: 0, escapes: 0, observedDays: 0, reviewUsd: 0, escalatedOpus: false },
    { slug: 'd2', ticketId: 'tk-d2', workType: 'docs', protected: false, landed: true, reviews: 0, realCatches: 0, escapes: 0, observedDays: 0, reviewUsd: 0, escalatedOpus: false },
  ];
}

/**
 * The SAME 12 lanes in the census shape (`--lanes-json` census acceptance). The census's
 * `escape_window_days` IS the days the lane has been observed after landing (values like 10.3 / 13.2 /
 * 1.8 in the frozen census), so here it mirrors each record's `observedDays` — and `null` where the lane
 * states none.
 */
function lanesCensusShape() {
  return [
    { slug: 't1', landed: true, reviews_total: 2, real_catch_n: 1, escapes: [], escape_window_days: 10, review_cost_usd: 0.5, escalated_opus: true },
    { slug: 't2', landed: true, reviews_total: 1, real_catch_n: 0, escapes: [], escape_window_days: 3, review_cost_usd: 0.3, escalated_opus: false },
    { slug: 't3', landed: true, reviews_total: 3, real_catch_n: 2, escapes: [{}], escape_window_days: 8, review_cost_usd: 0.9, escalated_opus: false },
    { slug: 't4', landed: true, reviews_total: 1, real_catch_n: 1, escapes: [], escape_window_days: null, review_cost_usd: 0.4, escalated_opus: false },
    { slug: 't5', landed: true, reviews_total: 1, real_catch_n: 0, escapes: [], escape_window_days: 2, review_cost_usd: 0.2, escalated_opus: false },
    { slug: 'f1', landed: true, reviews_total: 2, real_catch_n: 1, escapes: [], escape_window_days: 0, review_cost_usd: 0.4, escalated_opus: false },
    { slug: 'f2', landed: true, reviews_total: 1, real_catch_n: 0, escapes: [], escape_window_days: null, review_cost_usd: 0.2, escalated_opus: false },
    { slug: 'b1', landed: true, reviews_total: 5, real_catch_n: 0, escapes: [], escape_window_days: 0, review_cost_usd: 0.8, escalated_opus: false },
    { slug: 'b2', landed: true, reviews_total: 5, real_catch_n: 0, escapes: [], escape_window_days: 0, review_cost_usd: 0.8, escalated_opus: false },
    { slug: 'b3', landed: true, reviews_total: 5, real_catch_n: 0, escapes: [], escape_window_days: 0, review_cost_usd: 0.8, escalated_opus: false },
    { slug: 'd1', landed: true, reviews_total: 0, real_catch_n: 0, escapes: [], escape_window_days: 0, review_cost_usd: 0, escalated_opus: false },
    { slug: 'd2', landed: true, reviews_total: 0, real_catch_n: 0, escapes: [], escape_window_days: 0, review_cost_usd: 0, escalated_opus: false },
  ];
}

function laneWorkTypeMap() {
  return {
    t1: 'tooling', t2: 'tooling', t3: 'tooling', t4: 'tooling', t5: 'tooling',
    f1: 'feature', f2: 'feature', b1: 'burndown', b2: 'burndown', b3: 'burndown',
    d1: 'docs', d2: 'docs', protected: ['t1', 'b1', 'f1'],
  };
}

function rowByWorkType(report, workType) {
  return report.rows.find((row) => row.workType === workType);
}

test('12 lanes across 4 work types + 3 protected give hand-computed rows (record shape, --lanes-json)', () => {
  const file = writeJsonFile('lanes.json', lanesRecordShape());
  const out = sink();
  const code = cli.main(['--by-work-type', '--lanes-json', file, '--json'], { out });
  assert.equal(code, 0);
  const report = JSON.parse(out.text());

  const tooling = rowByWorkType(report, 'tooling');
  assert.deepEqual({ ...tooling, catchRate: null, escapeRate: null }, {
    workType: 'tooling', scenario: 'S10', lanes: 5, withOutcome: 5, reviewedLanes: 5, reviews: 8,
    realCatches: 4, lanesWithCatch: 3, escapes: 1, observed7d: 2, reviewUsd: 2.3, escalatedOpus: 1,
    catchRate: null, escapeRate: null,
  });
  assert.equal(tooling.catchRate, 0.6);
  assert.equal(tooling.escapeRate, 0.2);

  const feature = rowByWorkType(report, 'feature');
  assert.equal(feature.scenario, 'S9');
  assert.equal(feature.lanes, 2);
  assert.equal(feature.reviews, 3);
  assert.equal(feature.catchRate, 'n too small');
  assert.equal(feature.escapeRate, 'n too small');

  const burndown = rowByWorkType(report, 'burndown');
  assert.equal(burndown.scenario, 'S6');
  assert.equal(burndown.reviews, 15);
  assert.equal(burndown.reviewUsd, 2.4);
  assert.equal(burndown.catchRate, 'n too small');

  const docs = rowByWorkType(report, 'docs');
  assert.equal(docs.scenario, 'S3');
  assert.equal(docs.reviewedLanes, 0);
  assert.equal(docs.catchRate, 'n too small');

  // rows are ordered S1..S11 (only present types), never alphabetically
  assert.deepEqual(report.rows.map((row) => row.workType), ['docs', 'burndown', 'feature', 'tooling']);

  const total = report.total;
  assert.equal(total.lanes, 12);
  assert.equal(total.withOutcome, 12);
  assert.equal(total.reviewedLanes, 10);
  assert.equal(total.reviews, 26);
  assert.equal(total.realCatches, 5);
  assert.equal(total.lanesWithCatch, 4);
  assert.equal(total.escapes, 1);
  assert.equal(total.observed7d, 2);
  assert.equal(total.reviewUsd, 5.3);
  assert.equal(total.escalatedOpus, 1);
  assert.equal(total.catchRate, 0.4);
  assert.equal(total.escapeRate, 0.0833);

  const s12 = report.s12;
  assert.equal(s12.scenario, 'S12');
  assert.equal(s12.lanes, 3);
  assert.equal(s12.withOutcome, 3);
  assert.equal(s12.reviewedLanes, 3);
  assert.equal(s12.reviews, 9);
  assert.equal(s12.realCatches, 2);
  assert.equal(s12.lanesWithCatch, 2);
  assert.equal(s12.escapes, 0);
  assert.equal(s12.observed7d, 1);
  assert.equal(s12.reviewUsd, 1.7);
  assert.equal(s12.escalatedOpus, 1);
});

test('the census shape reproduces the same rows through --lanes-json + --work-type-map', () => {
  const lanesFile = writeJsonFile('census.json', lanesCensusShape());
  const mapFile = writeJsonFile('map.json', laneWorkTypeMap());
  const out = sink();
  const code = cli.main(['--by-work-type', '--lanes-json', lanesFile, '--work-type-map', mapFile, '--json'], { out });
  assert.equal(code, 0);
  const report = JSON.parse(out.text());

  assert.deepEqual(report.rows.map((row) => row.workType), ['docs', 'burndown', 'feature', 'tooling']);
  const tooling = rowByWorkType(report, 'tooling');
  assert.equal(tooling.lanes, 5);
  assert.equal(tooling.reviews, 8);
  assert.equal(tooling.realCatches, 4);
  assert.equal(tooling.escapes, 1);
  assert.equal(tooling.reviewUsd, 2.3);
  assert.equal(tooling.escalatedOpus, 1);
  // the census escape_window_days IS the days observed: t1 (10) and t3 (8) clear the 7-day mark
  assert.equal(tooling.observed7d, 2);
  assert.equal(report.total.lanes, 12);
  assert.equal(report.total.observed7d, 2);
  assert.equal(report.s12.lanes, 3);
  assert.equal(report.s12.observed7d, 1);
  assert.equal(report.s12.reviews, 9);
});

test('a rate under n=5 prints "n too small" in both JSON and text; n≥5 prints a number', () => {
  const file = writeJsonFile('lanes.json', lanesRecordShape());
  const outJson = sink();
  cli.main(['--by-work-type', '--lanes-json', file, '--json'], { out: outJson });
  const report = JSON.parse(outJson.text());
  assert.equal(rowByWorkType(report, 'burndown').catchRate, 'n too small'); // reviewedLanes 3 < 5
  assert.equal(typeof rowByWorkType(report, 'tooling').catchRate, 'number'); // reviewedLanes 5

  const outText = sink();
  assert.equal(cli.main(['--by-work-type', '--lanes-json', file], { out: outText }), 0);
  const text = outText.text();
  assert.match(text, /n too small/);
  assert.match(text, /0\.6/); // tooling catchRate
  assert.match(text, /sunset:/);
});

test('the L2 sunset verdict for 0, 9, 10-with-0 and 10-with-1 second-only catches', () => {
  const l2 = (n, secondOnly) => {
    const lanes = Array.from({ length: n }, (_, i) => ({
      slug: `s${i}`, workType: 'tooling', landed: true, reviews: 2, realCatches: 0, reviewLevel: 'L2',
      l2SecondOnlyCatch: i < secondOnly,
    }));
    return wt.buildWorkTypeReport({ lanes }).sunset;
  };
  assert.equal(l2(0, 0).verdict, 'waiting (0/10 L2 lanes)');
  assert.equal(l2(9, 0).verdict, 'waiting (9/10 L2 lanes)');
  const tenZero = l2(10, 0);
  assert.equal(tenZero.l2LandedLanes, 10);
  assert.equal(tenZero.secondOnlyCatchLanes, 0);
  assert.equal(tenZero.threshold, 10);
  assert.equal(tenZero.verdict, '0 of 10: S10 may drop to L1 by an owner-approved policy change');
  const tenOne = l2(10, 1);
  assert.equal(tenOne.secondOnlyCatchLanes, 1);
  assert.equal(tenOne.verdict, 'keep L2');
  // only LANDED L2 lanes count
  const unlanded = wt.buildWorkTypeReport({ lanes: Array.from({ length: 10 }, (_, i) => ({ slug: `u${i}`, workType: 'tooling', landed: i > 0, reviewLevel: 'L2' })) }).sunset;
  assert.equal(unlanded.l2LandedLanes, 9);
});

test('detectEscapes (a): a revert trailer and a Revert "land(<slug>)" subject count; a day-8 event is ignored', () => {
  const lane = { slug: 'my-slug', landCommits: [{ sha: landSha, at: wtAt(0), files: ['lib/x.js'] }] };
  const positives = wt.detectEscapes({
    lane,
    laterCommits: [
      { sha: 'deadbeef'.repeat(5), at: wtAt(1), subject: 'Revert "bump"', body: `This reverts commit ${landSha}.` },
      { sha: 'cafe'.repeat(10), at: wtAt(2), subject: 'Revert "land(my-slug): drop it"', body: '' },
    ],
  });
  assert.deepEqual(positives, [
    { criterion: 'a', ref: 'deadbeef'.repeat(5) },
    { criterion: 'a', ref: 'cafe'.repeat(10) },
  ]);
  // negative: reverts a different sha
  assert.deepEqual(wt.detectEscapes({
    lane,
    laterCommits: [{ sha: otherSha, at: wtAt(1), subject: 'Revert "x"', body: `This reverts commit ${otherSha}.` }],
  }), []);
  // negative: an event at day 8 is outside the 7-day window
  assert.deepEqual(wt.detectEscapes({
    lane,
    laterCommits: [{ sha: otherSha, at: wtAt(8), subject: 'Revert "x"', body: `This reverts commit ${landSha}.` }],
  }), []);
});

test('detectEscapes (b): a later fix commit naming the slug AND touching a land file counts; a land( commit does not', () => {
  const lane = { slug: 'my-slug', landCommits: [{ sha: landSha, at: wtAt(0), files: ['lib/x.js'] }] };
  const positive = wt.detectEscapes({
    lane,
    laterCommits: [{ sha: otherSha, at: wtAt(2), subject: 'fix: correct my-slug regression', body: '', files: ['lib/x.js', 'lib/y.js'] }],
  });
  assert.deepEqual(positive, [{ criterion: 'b', ref: otherSha }]);
  // negative: names the slug but touches none of the land files
  assert.deepEqual(wt.detectEscapes({
    lane,
    laterCommits: [{ sha: otherSha, at: wtAt(2), subject: 'fix: my-slug', body: '', files: ['lib/other.js'] }],
  }), []);
  // negative: a later land( commit of the SAME slug is not an escape
  assert.deepEqual(wt.detectEscapes({
    lane,
    laterCommits: [{ sha: otherSha, at: wtAt(2), subject: 'land(my-slug): fixes it', body: '', files: ['lib/x.js'] }],
  }), []);
});

test('detectEscapes (c): an auto-revert record naming a land commit counts; another commit does not', () => {
  const lane = { slug: 'my-slug', landCommits: [{ sha: landSha, at: wtAt(0), files: [] }] };
  assert.deepEqual(wt.detectEscapes({ lane, autoReverts: [{ commit: landSha, at: wtAt(1) }] }),
    [{ criterion: 'c', ref: landSha }]);
  assert.deepEqual(wt.detectEscapes({ lane, autoReverts: [{ commit: otherSha, at: wtAt(1) }] }), []);
});

test('detectEscapes (d): fix-requests, an own self-fault report, and another lane\'s red/regression report', () => {
  const lane = { slug: 'my-slug', landCommits: [{ sha: landSha, at: wtAt(0), files: [] }] };
  assert.deepEqual(wt.detectEscapes({ lane, fixRequests: [{ commit: landSha, at: wtAt(1) }] }),
    [{ criterion: 'd', ref: landSha }]);
  // own report with a self-fault phrase (case-insensitive)
  assert.deepEqual(wt.detectEscapes({
    lane,
    reports: [{ ticketId: 'tk', slug: 'my-slug', at: wtAt(1), text: 'I introduced this regression and I fixed it.' }],
  }), [{ criterion: 'd', ref: `report:tk@${wtAt(1)}` }]);
  // another lane's report naming the slug + regression
  assert.deepEqual(wt.detectEscapes({
    lane,
    reports: [{ ticketId: 'tk2', slug: 'other-slug', at: wtAt(1), text: 'main red after my-slug landed: a regression' }],
  }), [{ criterion: 'd', ref: `report:tk2@${wtAt(1)}` }]);
  // negative: own report with no self-fault phrase
  assert.deepEqual(wt.detectEscapes({
    lane,
    reports: [{ ticketId: 'tk', slug: 'my-slug', at: wtAt(1), text: 'all green, nothing to report' }],
  }), []);
  // negative: another lane's report names the slug but neither red nor regression
  assert.deepEqual(wt.detectEscapes({
    lane,
    reports: [{ ticketId: 'tk2', slug: 'other-slug', at: wtAt(1), text: 'cross-checked my-slug output' }],
  }), []);
  // negative: `red` only inside a word ("required", "covered") does not count
  assert.deepEqual(wt.detectEscapes({
    lane,
    reports: [{ ticketId: 'tk2', slug: 'other-slug', at: wtAt(1), text: 'my-slug required a rebase; covered' }],
  }), []);
  // negative: a longer slug sharing the prefix is not this lane
  assert.deepEqual(wt.detectEscapes({
    lane,
    reports: [{ ticketId: 'tk2', slug: 'other-slug', at: wtAt(1), text: 'main red after my-slug-b landed' }],
  }), []);
  // negative: a day-8 report is outside the window
  assert.deepEqual(wt.detectEscapes({
    lane,
    reports: [{ ticketId: 'tk', slug: 'my-slug', at: wtAt(8), text: 'this regression is my fault' }],
  }), []);
});

test('--work-type-map: a lane missing from the map is unclassified', () => {
  const lanesFile = writeJsonFile('lanes.json', [
    { slug: 'known', landed: true, reviews: 1, realCatches: 0, escapes: 0, reviewUsd: 0, escalatedOpus: false },
    { slug: 'mystery', landed: true, reviews: 0, realCatches: 0, escapes: 0, reviewUsd: 0, escalatedOpus: false },
  ]);
  const mapFile = writeJsonFile('map.json', { known: 'feature' });
  const out = sink();
  cli.main(['--by-work-type', '--lanes-json', lanesFile, '--work-type-map', mapFile, '--json'], { out });
  const report = JSON.parse(out.text());
  assert.equal(rowByWorkType(report, 'feature').lanes, 1);
  assert.equal(rowByWorkType(report, 'unclassified').lanes, 1);
});

test('--by-work-type from core.db stays read-only and reads the DB path', () => {
  const dir = buildFixture({
    lanes: [
      { ticket_id: 'l1', slug: 'alpha', ctm_session_id: 'leadA', model_choice_json: JSON.stringify({ tier: 'economy' }) },
      { ticket_id: 'l2', slug: 'beta', ctm_session_id: 'leadB' },
    ],
    reviews: [
      { id: 'r1', ticket_id: 'l1', round: 1, head: 'h1', state: 'done', verdict: 'request_changes', worker_ctm_session_id: 'rvA', worker_generation: 1, reviewer_mode: 'fresh', requested_at: at(0), settled_at: at(5) },
      { id: 'r2', ticket_id: 'l1', round: 2, head: 'h2', state: 'done', verdict: 'approve', worker_ctm_session_id: 'rvA', worker_generation: 2, reviewer_mode: 'warm', requested_at: at(10), settled_at: at(15) },
    ],
    usage: [{ session_id: 'rvA', ts: ms(0), cost_micros: 500000 }],
    workerSessions: [],
  });
  const mapFile = writeJsonFile('map.json', { alpha: 'tooling', beta: 'burndown' });
  const out = sink();
  const code = cli.main(['--data-dir', dir, '--by-work-type', '--work-type-map', mapFile, '--json'], { out });
  assert.equal(code, 0);
  const report = JSON.parse(out.text());
  const tooling = rowByWorkType(report, 'tooling');
  assert.equal(tooling.lanes, 1);
  assert.equal(tooling.reviews, 2);
  assert.equal(tooling.realCatches, 1);
  assert.equal(tooling.reviewUsd, 0.5);
  // the DB path opens read-only: a write through the same handle throws
  const handle = cli.openReadOnlyDb(path.join(dir, 'core.db'));
  try {
    assert.throws(() => handle.exec('CREATE TABLE should_not_exist (a INTEGER)'), /readonly|read-only|attempt to write/i);
  } finally {
    handle.close();
  }
});

/* ------------------------------------------------------------------ *
 * The three review findings
 * ------------------------------------------------------------------ */

test('the census escape_window_days IS days observed and maps to observedDays', () => {
  const lane = wt.normalizeLane({ slug: 'x', landed: true, escape_window_days: 10.3 });
  assert.equal(lane.observedDays, 10.3);
  const report = wt.buildWorkTypeReport({ lanes: [
    { slug: 'x', workType: 'tooling', landed: true, escape_window_days: 10.3 },
    { slug: 'y', workType: 'tooling', landed: true, escape_window_days: 1.8 },
  ] });
  assert.equal(rowByWorkType(report, 'tooling').observed7d, 1);
});

test('a land( subject collides only on the exact slug (or a -<6-8 hex> suffix)', () => {
  assert.equal(wt.isLandSubjectForSlug('land(queue-nits): Merge', 'queue-nits'), true);
  assert.equal(wt.isLandSubjectForSlug('land(queue-nits-1a2b3c): Merge', 'queue-nits'), true);
  assert.equal(wt.isLandSubjectForSlug('land(queue-nits-abc12345): Merge', 'queue-nits'), true);
  assert.equal(wt.isLandSubjectForSlug('land(queue-nits-b-1a2b3c): Merge', 'queue-nits'), false);
  assert.equal(wt.isLandSubjectForSlug('land(queue-nits-b): Merge', 'queue-nits'), false);
  // detectEscapes (a): a Revert of a DIFFERENT slug is not this lane's escape
  const lane = { slug: 'queue-nits', landCommits: [{ sha: landSha, at: wtAt(0), files: ['lib/x.js'] }] };
  assert.deepEqual(wt.detectEscapes({
    lane,
    laterCommits: [{ sha: otherSha, at: wtAt(1), subject: 'Revert "land(queue-nits-b-1a2b3c): x"', body: '' }],
  }), []);
  assert.deepEqual(wt.detectEscapes({
    lane,
    laterCommits: [{ sha: otherSha, at: wtAt(1), subject: 'Revert "land(queue-nits): x"', body: '' }],
  }), [{ criterion: 'a', ref: otherSha }]);
  // the CLI's land-commit matcher applies the same exact-slug rule
  assert.deepEqual(cli.landCommitsForSlug([
    { sha: 'a'.repeat(40), subject: 'land(queue-nits): ok', at: wtAt(0), files: [] },
    { sha: 'b'.repeat(40), subject: 'land(queue-nits-b-1a2b3c): other', at: wtAt(0), files: [] },
  ], 'queue-nits').map((c) => c.sha), ['a'.repeat(40)]);
});

test('--landing-root reads auto-revert and fix-request JSON records read-only', () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'fix-requests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'jobs', 'rev1.json'), JSON.stringify({ kind: 'revert', id: 'rev1', revertOf: { commit: landSha }, createdAt: wtAt(1) }));
  fs.writeFileSync(path.join(root, 'jobs', 'land1.json'), JSON.stringify({ kind: 'land', id: 'land1', tip: otherSha }));
  fs.writeFileSync(path.join(root, 'fix-requests', 'fr1.json'), JSON.stringify({ id: 'fr1', kind: 'main_red', verifierTip: landSha, createdAt: wtAt(2) }));
  fs.writeFileSync(path.join(root, 'fix-requests', 'torn.json'), '{not json');

  const records = cli.readLandingRecords(root);
  assert.deepEqual(records.autoReverts, [{ commit: landSha, at: wtAt(1) }]);
  assert.deepEqual(records.fixRequests, [{ commit: landSha, at: wtAt(2) }]);
  // a missing dir is empty, never a throw
  assert.deepEqual(cli.readLandingRecords(path.join(root, 'nope')), { autoReverts: [], fixRequests: [] });
  // nothing was written under the root
  assert.deepEqual(fs.readdirSync(path.join(root, 'jobs')).sort(), ['land1.json', 'rev1.json']);
});

test('the DB path reads program_lane_outcomes tolerantly for hasOutcome', () => {
  const dir = buildFixture({
    lanes: [
      { ticket_id: 'l1', slug: 'alpha', ctm_session_id: 'leadA' },
      { ticket_id: 'l2', slug: 'beta', ctm_session_id: 'leadB' },
    ],
    reviews: [], usage: [], workerSessions: [],
  });
  const mapFile = writeJsonFile('map.json', { alpha: 'tooling', beta: 'tooling' });
  // add the outcomes table by hand (buildFixture predates it); label 'delivered' == an outcome
  const core = new DatabaseSync(path.join(dir, 'core.db'));
  core.exec("CREATE TABLE program_lane_outcomes (ticket_id TEXT PRIMARY KEY, label TEXT, ended_at TEXT, computed_at TEXT)");
  core.prepare('INSERT INTO program_lane_outcomes (ticket_id, label, ended_at, computed_at) VALUES (?,?,?,?)')
    .run('l1', 'delivered', wtAt(0), wtAt(0));
  core.prepare('INSERT INTO program_lane_outcomes (ticket_id, label, ended_at, computed_at) VALUES (?,?,?,?)')
    .run('l2', 'not_delivered', wtAt(0), wtAt(0));
  core.close();

  const out = sink();
  assert.equal(cli.main(['--data-dir', dir, '--by-work-type', '--work-type-map', mapFile, '--json'], { out }), 0);
  const report = JSON.parse(out.text());
  const tooling = rowByWorkType(report, 'tooling');
  assert.equal(tooling.lanes, 2);
  assert.equal(tooling.withOutcome, 1); // only the 'delivered' lane has an outcome (neither landed)
  assert.equal(tooling.escapeRate, 'n too small');
});

// ===================================================================================================
// An economy lane on 'final2' is POLICY-CARRIED — it is not "no policy". The
// no-policy flag must use the shared final-policy predicate, so 'final2' reads exactly like 'final'.
// ===================================================================================================

test('an economy lane on final2 is not flagged and publishes review_policy:"final2"', () => {
  const report = buildFinalReviewReport({
    programId: 'p',
    lanes: [{ ticketId: 'econ-f2', slug: 'f2', laneClass: 'implementation', ctmSessionId: 'leadF', modelChoice: { tier: 'economy' } }],
    reviews: [{
      id: 'r1', ticketId: 'econ-f2', round: 1, head: 'h', state: 'done', verdict: 'approve',
      workerCtmSessionId: 'rvf', reviewerMode: 'fresh', requestedAt: at(0), settledAt: at(5),
    }],
    usage: [],
    generations: [],
    reviewPolicyByTicket: { 'econ-f2': 'final2' },
  });

  assert.deepEqual(report.no_policy_economy_lanes, [], 'final2 is a review policy');
  assert.equal(report.lanes.find((lane) => lane.ticket_id === 'econ-f2').review_policy, 'final2');
});

test('(control): an economy lane on "none" is still flagged as no-policy', () => {
  const report = buildFinalReviewReport({
    programId: 'p',
    lanes: [{ ticketId: 'econ-none', slug: 'n', laneClass: 'implementation', ctmSessionId: 'leadN', modelChoice: { tier: 'economy' } }],
    reviews: [],
    usage: [],
    generations: [],
    reviewPolicyByTicket: { 'econ-none': 'none' },
  });

  assert.deepEqual(report.no_policy_economy_lanes, ['econ-none']);
});

/* ------------------------------------------------------------------ *
 * --by-cell
 *
 * The ledger fixture is a fresh core.db with program_lanes (for the --program join) and
 * program_lane_outcomes; the CLI is driven IN-PROCESS. Rows with a NULL pair_key OR cell land in ONE
 * (unrecorded) bucket, so the per-row n values always reconcile to the totals.
 * ------------------------------------------------------------------ */

const CELL_PAIR_ONE = pairKeyOf('cell-strong-one', 'cell-economy-one');
const CELL_PAIR_TWO = pairKeyOf('cell-strong-two', 'cell-economy-two');
const CELL_A = 'feature/recipe/ordinary';
const CELL_B = 'bugfix/judgement/ordinary';

/**
 * A seeded ledger: cell A under pair one (4 economy-led, 2 of them bad under the rule),
 * cell B under pair two (strong-led only), and two NULL-identity rows that must fold into one
 * (unrecorded) bucket. `settled = 0` rows are in `n` but never counted bad (bad is settled-only).
 */
function cellLedger() {
  return [
    // cell A / pair one — 4 economy-led (a1 and a2 bad), 1 strong-led
    { ticket_id: 'tk-a1', program_id: 'prg_alpha', cell: CELL_A, pair_key: CELL_PAIR_ONE, lead_role: 'economy', settled: 1, takeover_trigger: 'T4', review_rounds: 2, escapes_7d: 1, ended_at: '2027-01-02T00:00:00.000Z' },
    { ticket_id: 'tk-a2', program_id: 'prg_alpha', cell: CELL_A, pair_key: CELL_PAIR_ONE, lead_role: 'economy', settled: 1, label: 'not_delivered', drop_cause: 'model_fault', review_rounds: 3, escapes_7d: 0, ended_at: '2027-01-03T00:00:00.000Z' },
    { ticket_id: 'tk-a3', program_id: 'prg_alpha', cell: CELL_A, pair_key: CELL_PAIR_ONE, lead_role: 'economy', settled: 1, label: 'not_delivered', drop_cause: 'owner_cancelled', review_rounds: 1, escapes_7d: 0, ended_at: '2027-01-04T00:00:00.000Z' },
    // settled = 0 ⇒ a T8 trigger here is NOT a bad outcome (bad is settled-only)
    { ticket_id: 'tk-a4', program_id: 'prg_alpha', cell: CELL_A, pair_key: CELL_PAIR_ONE, lead_role: 'economy', settled: 0, takeover_trigger: 'T8', review_rounds: 2, escapes_7d: 2, ended_at: '2027-01-05T00:00:00.000Z' },
    { ticket_id: 'tk-a5', program_id: 'prg_alpha', cell: CELL_A, pair_key: CELL_PAIR_ONE, lead_role: 'strong', settled: 1, takeover_trigger: 'T7', review_rounds: 2, escapes_7d: 0, ended_at: '2027-01-06T00:00:00.000Z' },
    // cell B / pair two — strong-led only (never economy, so never bad)
    { ticket_id: 'tk-b1', program_id: 'prg_alpha', cell: CELL_B, pair_key: CELL_PAIR_TWO, lead_role: 'strong', settled: 1, review_rounds: 1, escapes_7d: 0, ended_at: '2027-01-07T00:00:00.000Z' },
    { ticket_id: 'tk-b2', program_id: 'prg_alpha', cell: CELL_B, pair_key: CELL_PAIR_TWO, lead_role: 'strong', settled: 1, takeover_trigger: 'T4', review_rounds: 2, escapes_7d: 0, ended_at: '2027-01-08T00:00:00.000Z' },
    // NULL identity (a NULL pair_key, then a NULL cell) → the ONE (unrecorded) bucket
    { ticket_id: 'tk-n1', program_id: 'prg_beta', cell: CELL_A, pair_key: null, lead_role: 'economy', settled: 1, takeover_trigger: 'T4', review_rounds: 1, escapes_7d: 0, ended_at: '2027-01-09T00:00:00.000Z' },
    { ticket_id: 'tk-n2', program_id: 'prg_beta', cell: null, pair_key: CELL_PAIR_ONE, lead_role: 'economy', settled: 0, review_rounds: 3, escapes_7d: 5, ended_at: '2027-01-10T00:00:00.000Z' },
  ];
}

/** Build a core.db carrying program_lanes + program_lane_outcomes from `rows`. */
function buildCellFixture(rows) {
  const dir = tempDir();
  const core = new DatabaseSync(path.join(dir, 'core.db'));
  core.exec(`
    CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT);
    CREATE TABLE program_lane_outcomes (ticket_id TEXT PRIMARY KEY, label TEXT, drop_cause TEXT, failure_codes TEXT,
      settled INTEGER, ended_at TEXT, nature TEXT, risk TEXT, cell TEXT, pair_key TEXT, lead_role TEXT,
      takeover_trigger TEXT, review_rounds INTEGER, escapes_7d INTEGER,
      cost_usd_total REAL, cost_usd_strong REAL, cost_usd_economy REAL);
  `);
  const insLane = core.prepare('INSERT INTO program_lanes (ticket_id, program_id) VALUES (?,?)');
  const insRow = core.prepare(`INSERT INTO program_lane_outcomes (ticket_id, label, drop_cause, failure_codes, settled,
    ended_at, nature, risk, cell, pair_key, lead_role, takeover_trigger, review_rounds, escapes_7d,
    cost_usd_total, cost_usd_strong, cost_usd_economy) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of rows) {
    insLane.run(row.ticket_id, row.program_id || 'prg_alpha');
    insRow.run(row.ticket_id, row.label || null, row.drop_cause || null, row.failure_codes || null,
      row.settled === undefined ? 0 : row.settled, row.ended_at || null, row.nature || null, row.risk || null,
      row.cell || null, row.pair_key || null, row.lead_role || null, row.takeover_trigger || null,
      row.review_rounds === undefined ? null : row.review_rounds,
      row.escapes_7d === undefined ? null : row.escapes_7d, null, null, null);
  }
  core.close();
  return dir;
}

test('isBadOutcome is the predicate — T4/T7/T8, or a model-attributed not_delivered', () => {
  assert.equal(cellReport.isBadOutcome({ takeover_trigger: 'T4' }), true);
  assert.equal(cellReport.isBadOutcome({ takeover_trigger: 'T7' }), true);
  assert.equal(cellReport.isBadOutcome({ takeover_trigger: 'T8' }), true);
  assert.equal(cellReport.isBadOutcome({ takeover_trigger: 'T1' }), false, 'a non-listed trigger is not bad');
  assert.equal(cellReport.isBadOutcome({ label: 'not_delivered', drop_cause: 'model_fault' }), true);
  assert.equal(cellReport.isBadOutcome({ label: 'not_delivered' }), true, 'no cause ⇒ model-attributed');
  assert.equal(cellReport.isBadOutcome({ label: 'not_delivered', drop_cause: 'owner_cancelled' }), false, 'the non-model cause');
  assert.equal(cellReport.isBadOutcome({ label: 'delivered' }), false);
  assert.equal(cellReport.isBadOutcome({}), false);
});

test('buildCellReport folds to one row per (pair_key, cell) + totals; NULL identity → (unrecorded)', () => {
  const rows = cellLedger();
  const snapshot = JSON.parse(JSON.stringify(rows));
  const report = cellReport.buildCellReport(rows);

  // one row per group, the (unrecorded) bucket LAST
  assert.equal(report.rows.length, 3);
  assert.equal(report.rows.at(-1).pair_key, cellReport.UNRECORDED);
  assert.equal(report.rows.at(-1).cell, cellReport.UNRECORDED);

  // cell A: n 5 = 4 economy + 1 strong; bad = a1 (T4) + a2 (not_delivered/model_fault) = 2; a4 unsettled
  const a = report.rows.find((row) => row.cell === CELL_A);
  assert.deepEqual(a, {
    pair_key: CELL_PAIR_ONE, cell: CELL_A, n: 5, n_economy_led: 4, n_strong_led: 1,
    bad: 2, bad_rate: 0.5, lower95: clopperPearson(2, 4).lower, upper95: clopperPearson(2, 4).upper,
    breakeven: BREAKEVEN_DEFAULT, mean_rounds: 2, escapes: 3,
  });
  // the CP bounds are the exact 95% interval for 2 of 4, hand-computed
  assert.ok(Math.abs(a.lower95 - 0.0676) <= 0.0001, `cell A lower95 ${a.lower95} ≈ 0.0676`);
  assert.ok(Math.abs(a.upper95 - 0.9324) <= 0.0001, `cell A upper95 ${a.upper95} ≈ 0.9324`);

  // cell B: strong-led only ⇒ no economy denominator, so bad_rate is null and the bounds are the whole [0,1]
  const b = report.rows.find((row) => row.cell === CELL_B);
  assert.equal(b.n, 2);
  assert.equal(b.n_economy_led, 0);
  assert.equal(b.n_strong_led, 2);
  assert.equal(b.bad, 0);
  assert.equal(b.bad_rate, null, 'no economy-led rows ⇒ no rate to state');
  assert.deepEqual({ lower: b.lower95, upper: b.upper95 }, clopperPearson(0, 0));
  assert.equal(b.mean_rounds, 1.5);
  assert.equal(b.escapes, 0);

  // (unrecorded): both NULL-identity rows, 2 economy-led, 1 bad
  const u = report.rows.at(-1);
  assert.equal(u.n, 2);
  assert.equal(u.n_economy_led, 2);
  assert.equal(u.n_strong_led, 0);
  assert.equal(u.bad, 1);
  assert.equal(u.escapes, 5);

  // reconciliation: the row n values sum to the totals n == the ledger row count
  const sum = report.rows.reduce((acc, row) => acc + row.n, 0);
  assert.equal(sum, report.totals.n);
  assert.equal(report.totals.n, rows.length);
  assert.equal(report.totals.n_economy_led, 6);
  assert.equal(report.totals.n_strong_led, 3);
  assert.equal(report.totals.bad, 3);
  assert.equal(report.totals.escapes, 8);

  // purity: the input rows are untouched
  assert.deepEqual(rows, snapshot);
});

test('--by-cell over a seeded ledger reconciles and prints aggregates only', () => {
  const rows = cellLedger();
  const dir = buildCellFixture(rows);
  const out = sink();
  assert.equal(cli.main(['--data-dir', dir, '--by-cell', '--json'], { out }), 0);
  const report = JSON.parse(out.text());

  const sum = report.rows.reduce((acc, row) => acc + row.n, 0);
  assert.equal(sum, report.totals.n);
  assert.equal(report.totals.n, rows.length, 'sum of row n == in-scope ledger row count');
  assert.equal(report.rows.at(-1).pair_key, '(unrecorded)');

  // Aggregates only — no ticket id appears anywhere in the output
  const text = out.text();
  for (const row of rows) assert.ok(!text.includes(row.ticket_id), `output names no ticket id (${row.ticket_id})`);
});

test('--by-cell text renders one line per row, the totals row, and the aggregates-only footer', () => {
  const dir = buildCellFixture(cellLedger());
  const out = sink();
  assert.equal(cli.main(['--data-dir', dir, '--by-cell'], { out }), 0);
  const text = out.text();
  assert.match(text, /cell report \(pair_key x cell\)/);
  assert.match(text, /pair_key/);
  assert.match(text, /\(unrecorded\)/);
  assert.match(text, /TOTAL/);
  assert.match(text, /aggregates only/);
});

test('--program narrows through program_lanes.program_id; --since floors ended_at', () => {
  const dir = buildCellFixture(cellLedger());

  const outAlpha = sink();
  assert.equal(cli.main(['--data-dir', dir, '--by-cell', '--program', 'prg_alpha', '--json'], { out: outAlpha }), 0);
  const alpha = JSON.parse(outAlpha.text());
  assert.equal(alpha.totals.n, 7, 'prg_alpha owns the five cell-A and two cell-B rows');
  assert.equal(alpha.rows.some((row) => row.pair_key === '(unrecorded)'), false);

  const outBeta = sink();
  cli.main(['--data-dir', dir, '--by-cell', '--program', 'prg_beta', '--json'], { out: outBeta });
  const beta = JSON.parse(outBeta.text());
  assert.equal(beta.totals.n, 2, 'prg_beta owns only the two NULL-identity rows');

  const outSince = sink();
  cli.main(['--data-dir', dir, '--by-cell', '--since', '2027-01-09T00:00:00.000Z', '--json'], { out: outSince });
  const since = JSON.parse(outSince.text());
  assert.equal(since.totals.n, 2, 'only the 01-09 and 01-10 rows clear the floor');
});

test('--by-cell opens core.db read-only and tolerates a missing outcomes table', () => {
  const dir = buildCellFixture(cellLedger());
  const handle = cli.openReadOnlyDb(path.join(dir, 'core.db'));
  try {
    assert.throws(() => handle.exec('CREATE TABLE should_not_exist (a INTEGER)'), /readonly|read-only|attempt to write/i);
  } finally {
    handle.close();
  }

  // a core.db WITHOUT program_lane_outcomes → an empty report, exit 0 (never a throw)
  const bare = tempDir();
  const core = new DatabaseSync(path.join(bare, 'core.db'));
  core.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT)');
  core.close();
  const out = sink();
  assert.equal(cli.main(['--data-dir', bare, '--by-cell', '--json'], { out }), 0);
  const report = JSON.parse(out.text());
  assert.deepEqual(report.rows, []);
  assert.equal(report.totals.n, 0);

  // a missing data dir is an empty report too, never a throw
  const missing = sink();
  assert.equal(cli.main(['--data-dir', path.join(os.tmpdir(), 'frv-cell-does-not-exist-xyz'), '--by-cell'], { out: missing }), 0);
  assert.match(missing.text(), /cell report \(pair_key x cell\)/);
});

test('readLaneOutcomeRows: an absent table reads as [] and --program needs no ledger-side program column', () => {
  const dir = buildCellFixture(cellLedger());
  const core = cli.openReadOnlyDb(path.join(dir, 'core.db'));
  try {
    const all = cli.readLaneOutcomeRows(core, {});
    assert.equal(all.length, 9);
    const alpha = cli.readLaneOutcomeRows(core, { program: 'prg_alpha' });
    assert.equal(alpha.length, 7);
    assert.deepEqual(alpha.map((row) => row.ticket_id).sort(), ['tk-a1', 'tk-a2', 'tk-a3', 'tk-a4', 'tk-a5', 'tk-b1', 'tk-b2']);
  } finally {
    core.close();
  }
});

/* ------------------------------------------------------------------ *
 * The DEFAULT lane-cost reader
 * (lib/lane-policy/lane-cost.js) walks the lane's session tree — the
 * lead, every delegated worker, the final reviewer and the fresh-takeover
 * worker — and sums the usage ledger per (part, model). Driven
 * IN-PROCESS over two node:sqlite temp DBs (no process, unit tier).
 *
 * The fixture tree (lead economy, 2 workers on economy, reviewer
 * strong, takeover strong, one call on a third model) sums exactly per
 * part and per role; total = all five parts; strong + economy + other = total.
 * A missing / empty / broken ledger names its reason and yields NULL.
 * Another lane's worker and another ticket's reviewer are never counted.
 * ------------------------------------------------------------------ */

const laneCost = require('../lib/lane-policy/lane-cost');

const COST_ECON = 'cost-economy-model';
const COST_STRONG = 'cost-strong-model';
const COST_THIRD = 'cost-third-model';

/** Two temp node:sqlite handles: core.db gets the tree tables, usage.db the ledger. */
function laneCostWorld() {
  const dir = tempDir();
  const core = new DatabaseSync(path.join(dir, 'core.db'));
  core.exec(`
    CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT);
    CREATE TABLE lane_final_reviews (id TEXT PRIMARY KEY, ticket_id TEXT, worker_ctm_session_id TEXT);
    CREATE TABLE program_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, payload_json TEXT);
  `);
  return { dir, core, usagePath: path.join(dir, 'usage.db') };
}

/** A usage ledger with the columns the reader sums, in a fresh temp dir. */
function usageLedger(calls, dir) {
  const usage = new DatabaseSync(path.join(dir, 'usage.db'));
  usage.exec('CREATE TABLE usage_calls (call_key TEXT PRIMARY KEY, session_id TEXT, model TEXT, cost_micros INTEGER)');
  const insert = usage.prepare('INSERT INTO usage_calls VALUES (?,?,?,?)');
  calls.forEach((call, i) => insert.run(`k${i}`, call.session_id, call.model, call.cost_micros));
  usage.close();
  return path.join(dir, 'usage.db');
}

/** The cost tree, seeded into a fresh world; `extra` adds isolation traps. */
function costWorld(extra = {}) {
  const world = laneCostWorld();
  const insWorker = world.core.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?,?)');
  insWorker.run('w-1', 'lead-10a');
  insWorker.run('w-2', 'w-1'); // a SECOND delegation level still reaches the lead
  insWorker.run('rv-10a', 'lead-10a');
  insWorker.run('tk-10a', 'lead-10a');
  world.core.prepare('INSERT INTO lane_final_reviews (id, ticket_id, worker_ctm_session_id) VALUES (?,?,?)')
    .run('rev-1', 'tk-10a', 'rv-10a');
  // the fresh-takeover record the reader reads through activeTakeover (READ-ONLY import)
  world.core.prepare('INSERT INTO program_events (kind, payload_json) VALUES (?,?)')
    .run('lane.stage', JSON.stringify({ reason: 'fresh_takeover', ticket_id: 'tk-10a', worker_ctm_session_id: 'tk-10a' }));
  for (const [id, parent] of (extra.workers || [])) insWorker.run(id, parent);
  for (const review of (extra.reviews || [])) {
    world.core.prepare('INSERT INTO lane_final_reviews (id, ticket_id, worker_ctm_session_id) VALUES (?,?,?)')
      .run(review.id, review.ticket_id, review.worker_ctm_session_id);
  }
  const calls = [
    { session_id: 'lead-10a', model: COST_ECON, cost_micros: 1_500_000 },
    { session_id: 'lead-10a', model: COST_THIRD, cost_micros: 900_000 }, // the third model: total only
    { session_id: 'w-1', model: COST_ECON, cost_micros: 500_000 },
    { session_id: 'w-2', model: COST_ECON, cost_micros: 700_000 },
    { session_id: 'rv-10a', model: COST_STRONG, cost_micros: 2_500_000 },
    { session_id: 'tk-10a', model: COST_STRONG, cost_micros: 300_000 },
    ...(extra.calls || []),
  ];
  return { ...world, usagePath: usageLedger(calls, world.dir) };
}

const COST_LANE = { ticketId: 'tk-10a', ctmSessionId: 'lead-10a' };
const COST_MODELS = { strongModel: COST_STRONG, economyModel: COST_ECON };
const COST_PARTS = { lead: 1.5, workers: 1.2, review: 2.5, takeover: 0.3, other: 0.9 };

test('the default lane-cost reader sums the session tree per part and per role', async () => {
  const w = costWorld();
  const cost = await laneCost.readLaneCost(COST_LANE, COST_MODELS, { db: w.core, ticketId: 'tk-10a', usageDbPath: w.usagePath });
  w.core.close();

  assert.equal(cost.read, 'ok');
  assert.deepEqual(cost.parts, COST_PARTS, 'lead / workers / review / takeover / other, in dollars');
  assert.equal(cost.total, 6.4, 'cost_usd_total = all five parts');
  assert.equal(cost.strong, 2.8, 'the reviewer + takeover calls are the strong half of the pair');
  assert.equal(cost.economy, 2.7, 'the lead + worker calls are the economy half');
  const p = cost.parts;
  assert.ok(Math.abs((p.lead + p.workers + p.review + p.takeover + p.other) - cost.total) < 1e-9,
    'the five parts partition the total');
  assert.ok(Math.abs((cost.strong + cost.economy + p.other) - cost.total) < 1e-9,
    'strong + economy + other = total');
  assert.deepEqual(cost.rows, [
    { model: COST_ECON, usd: 2.7 }, { model: COST_STRONG, usd: 2.8 }, { model: COST_THIRD, usd: 0.9 },
  ], 'the legacy [{model, usd}] seam, one row per model');
});

test('another lane’s worker and another ticket’s reviewer are never in this tree', async () => {
  const w = costWorld({
    workers: [['other-w', 'other-lead']],
    reviews: [{ id: 'rev-other', ticket_id: 'tk-other', worker_ctm_session_id: 'other-rv' }],
    calls: [
      { session_id: 'other-w', model: COST_ECON, cost_micros: 99_000_000 },
      { session_id: 'other-rv', model: COST_STRONG, cost_micros: 88_000_000 },
    ],
  });
  const cost = await laneCost.readLaneCost(COST_LANE, COST_MODELS, { db: w.core, ticketId: 'tk-10a', usageDbPath: w.usagePath });
  w.core.close();

  assert.equal(cost.read, 'ok');
  assert.deepEqual(cost.parts, COST_PARTS, 'the other lane’s worker and the other ticket’s reviewer add nothing');
  assert.equal(cost.total, 6.4);
});

test('a missing, empty or broken usage ledger names its reason and yields NULL dollars', async () => {
  const w = laneCostWorld();
  w.core.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?,?)').run('w-1', 'lead-10b');
  const lane = { ticketId: 'tk-10b', ctmSessionId: 'lead-10b' };
  const deps = (usageDbPath) => ({ db: w.core, ticketId: 'tk-10b', usageDbPath });

  const missing = await laneCost.readLaneCost(lane, COST_MODELS, deps(path.join(w.dir, 'absent.db')));
  assert.equal(missing.read, 'no_usage_db');
  assert.deepEqual([missing.total, missing.strong, missing.economy], [null, null, null], 'NULL, never zeros');

  const emptyDir = tempDir();
  const noRows = await laneCost.readLaneCost(lane, COST_MODELS, deps(usageLedger([], emptyDir)));
  assert.equal(noRows.read, 'no_sessions');
  assert.equal(noRows.total, null);

  const broken = new DatabaseSync(path.join(w.dir, 'broken.db'));
  broken.exec('CREATE TABLE usage_calls (call_key TEXT PRIMARY KEY, session_id TEXT, model TEXT)');
  broken.prepare('INSERT INTO usage_calls VALUES (?,?,?)').run('x', 'lead-10b', COST_ECON);
  broken.close();
  const failed = await laneCost.readLaneCost(lane, COST_MODELS, deps(path.join(w.dir, 'broken.db')));
  assert.equal(failed.read, 'read_failed');
  assert.equal(failed.total, null);
  w.core.close();

  // a lane that names no session at all is `no_sessions` too, before any ledger is opened
  const bare = laneCostWorld();
  const noSessions = await laneCost.readLaneCost({ ticketId: 'tk-10b' }, COST_MODELS,
    { db: bare.core, ticketId: 'tk-10b', usageDbPath: path.join(bare.dir, 'absent.db') });
  assert.equal(noSessions.read, 'no_sessions');
  bare.core.close();
});

test('(lead review): the role split matches a model through the repo canonicalizer, never by exact string', async () => {
  const w = laneCostWorld();
  const insWorker = w.core.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?,?)');
  for (const id of ['w-10c', 'w-10c-2', 'w-10c-3', 'w-10c-4']) insWorker.run(id, 'lead-10c');
  // The marker spells the strong pick WITH its context decoration; the economy pick as `v4p1`.
  const marker = { strongModel: 'claude-opus-5-5[1m]', economyModel: 'deepseek-v4p1-flash' };
  const usagePath = usageLedger([
    { session_id: 'lead-10c', model: 'claude-opus-5-5', cost_micros: 2_000_000 }, // bracket differs
    { session_id: 'w-10c', model: 'Claude-Opus-5-5', cost_micros: 1_000_000 }, // case differs
    { session_id: 'w-10c-2', model: 'deepseek/deepseek-v4.1-flash', cost_micros: 500_000 }, // prefix + dot
    { session_id: 'w-10c-3', model: 'deepseek-v4p1-flash', cost_micros: 250_000 }, // exact
    { session_id: 'w-10c-4', model: 'deepseek-v4-flash', cost_micros: 400_000 }, // a DIFFERENT version
  ], w.dir);

  const cost = await laneCost.readLaneCost({ ticketId: 'tk-10c', ctmSessionId: 'lead-10c' }, marker,
    { db: w.core, ticketId: 'tk-10c', usageDbPath: usagePath });
  w.core.close();

  assert.equal(cost.read, 'ok');
  assert.equal(cost.strong, 3, 'the bracketed marker spelling and the case variant are the strong model');
  assert.equal(cost.economy, 0.75, 'both economy spellings (`v4p1` and `deepseek/deepseek-v4.1`) are the economy model');
  assert.equal(cost.parts.other, 0.4, '`deepseek-v4-flash` is a different version → `other`, never economy');
  assert.equal(cost.parts.lead, 2);
  assert.equal(cost.parts.workers, 1.75);
  assert.equal(cost.total, 4.15);
  assert.deepEqual(cost.rows, [
    { model: 'claude-opus-5-5', usd: 3 },
    { model: 'deepseek-v4-flash', usd: 0.4 },
    { model: 'deepseek-v4.1-flash', usd: 0.75 },
  ], 'one row per canonical model: the two economy spellings fold into one');
});
