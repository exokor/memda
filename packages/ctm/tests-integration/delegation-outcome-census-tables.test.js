'use strict';

// The four read-only measurement tables bin/delegation-outcome-census.js grew --
// T8 grader cost by ledger feature, T9 grade/verdict vs label agreement, T10 report_chars
// percentiles (REPORT_MIN_CHARS is derived from the p10), T11 route-decision empty candidates.
//
// The first choice for this file was the unit tier (tests/); that ratchet is at its
// ceiling (lint/test-file-count-baseline.json `tests` == the current count), so the
// fallback applies. This suite spawns the CLI and builds throw-away SQLite files -- exactly what
// the integration tier is for -- and lives in tests-integration/.
//
// Integration tier -- the CLI is spawned as a child process and every database is a synthetic
// fixture under one mkdtemp root. No real database is opened, no real transcript line is copied,
// and the CLI runs with HOME pointed at the temp tree so it cannot reach ~/.memda or ~/.codex.
//
// Fixture arithmetic (hand-computed, spelled out so a change that moves a number fails loudly):
//   * 16 `delegate-outcome-grade` rows: 15 x $0.0253 + 1 x $0.0258 = $0.4053, mean $0.02533125
//     -> cost_usd_sum=0.4053, cost_usd_avg=0.0253 at 4 dp.
//   * 4 route decisions: 3 x {"candidates":[]}, 1 x one candidate -> with_empty_candidates=3.
//   * 10 MEASURED helper_outcomes rows with report_chars 100..1000 -> nearest-rank
//     p10=100, p50=500, p90=900; plus 2 unmeasured/open rows so `all` is wider.
//   * 8 of the 10 graded rows agree with their label -> grade_vs_label n=10 agree=8 ratio=0.8.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const CLI = path.join(__dirname, '..', 'bin', 'delegation-outcome-census.js');

const SINCE = '2026-10-01T00:00:00Z';
const UNTIL = '2026-10-08T00:00:00Z';
const GRADE_FEATURE = 'delegate-outcome-grade';
const GRADE_COSTS = [...Array(15).fill(0.0253), 0.0258];
// Later than the three empty-candidate rows' own timestamps, earlier than the non-empty one.
const CANDIDATES_SINCE = '2026-10-05T00:00:00Z';

// [label, report_chars, grade.sufficient|null, facts.landing.landed]
// Rows 0..9 are the four MEASURED buckets; rows 10..11 are unmeasured/open.
const OUTCOME_ROWS = [
  ['accepted', 100, 1, 1], // label positive (accepted) + grade positive -> agree
  ['reworked', 200, 0, 0], // label negative + grade negative -> agree
  ['reworked', 300, 1, 0], // label negative + grade positive -> DISAGREE
  ['failed', 400, 0, 0], // agree
  ['redone', 500, 1, 1], // landed=1 makes the label side positive -> agree
  ['reworked', 600, 0, 0], // agree
  ['reworked', 700, 0, 0], // agree
  ['reworked', 800, 1, 0], // DISAGREE
  ['reworked', 900, 0, 0], // agree
  ['reworked', 1000, 0, 0], // agree
  ['unmeasured', 5000, null, 0],
  [null, 6000, null, 0],
];
const MEASURED_N = 10;
const MEASURED_REPORT_CHARS = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
const ALL_REPORT_CHARS = [...MEASURED_REPORT_CHARS, 5000, 6000];

let tree = null;

function buildFixture(root) {
  const dataDir = path.join(root, 'data');
  const landingDir = path.join(root, 'landing');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(landingDir, { recursive: true });
  // core.db / usage.db must exist and carry the two tables the shared readers open UNGUARDED
  // (readWorkerIndex / readLeadCalls); both are empty, so T1..T5 stay at zero.
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(`
    CREATE TABLE worker_sessions (ctm_session_id TEXT, route_alias TEXT, runtime_json TEXT, launch_json TEXT);
    CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, parent_agent_session_id TEXT);
  `);
  core.close();
  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec(`
    CREATE TABLE usage_calls (
      call_key TEXT, provider TEXT, session_id TEXT, agent_id TEXT, prompt_id TEXT, ts INTEGER,
      model TEXT, cost_micros INTEGER, source_file_id INTEGER, line_offset INTEGER
    );
  `);
  usage.close();

  const brainDb = path.join(root, 'brain.db');
  const db = new DatabaseSync(brainDb);
  db.exec(`
    CREATE TABLE model_usage_ledger (
      id TEXT PRIMARY KEY, feature TEXT, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER,
      latency_ms REAL, status TEXT, cost_usd REAL, metadata TEXT, created_at TEXT
    );
    CREATE TABLE helper_outcomes (
      id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, label TEXT, grade_json TEXT, facts_json TEXT,
      created_at TEXT, agent TEXT, task_class TEXT, route TEXT, model TEXT
    );
    CREATE TABLE delegate_route_decisions (
      id TEXT PRIMARY KEY, worker_id TEXT, task_class TEXT, harness TEXT, champion_route TEXT,
      champion_model TEXT, chosen_route TEXT, chosen_model TEXT, source TEXT, reason TEXT,
      inputs_json TEXT, created_at TEXT
    );
  `);
  try {
    const ledger = db.prepare('INSERT INTO model_usage_ledger (id, feature, model_id, input_tokens, output_tokens, latency_ms, status, cost_usd, metadata, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
    GRADE_COSTS.forEach((cost, i) => ledger.run(`g${i}`, GRADE_FEATURE, 'claude-opus-5-5', 5045, 258, 3800 + i, 'success', cost, null, '2026-10-04 12:00:00'));

    const outcome = db.prepare('INSERT INTO helper_outcomes (id, seq, kind, label, grade_json, facts_json, created_at, agent, task_class, route, model) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    // `sufficient` is written as a JSON boolean, which is the shape the grade fixtures use and
    // the reason T9 reads it through json_extract (SQLite turns true/false into 1/0).
    OUTCOME_ROWS.forEach(([label, rc, sufficient, landed], i) => outcome.run(
      `h${i}`, i, 'delegate', label,
      sufficient === null ? null : JSON.stringify({ sufficient: sufficient === 1 }),
      JSON.stringify({ report_chars: rc, landing: { landed } }),
      '2026-10-04 12:00:00', 'claude', 'implement', 'route-a', 'model-a',
    ));
    // A non-delegate row with a grade and report_chars must never leak into T9/T10.
    outcome.run('h-grader', 99, 'grader', 'accepted', JSON.stringify({ sufficient: 1 }), JSON.stringify({ report_chars: 1, landing: { landed: 1 } }), '2026-10-04 12:00:00', 'claude', 'implement', 'route-a', 'model-a');
    // A sufficient value that is NOT 0/1 (json_extract('{"sufficient":"yes"}') is the TEXT 'yes')
    // is not a grade, so it stays out of grade_vs_label -- and its null report_chars out of T10.
    outcome.run('h-odd', 98, 'delegate', 'unmeasured', JSON.stringify({ sufficient: 'yes' }), JSON.stringify({ report_chars: null, landing: { landed: 0 } }), '2026-10-04 12:00:00', 'claude', 'implement', 'route-a', 'model-a');

    const decision = db.prepare('INSERT INTO delegate_route_decisions (id, worker_id, task_class, harness, champion_route, champion_model, chosen_route, chosen_model, source, reason, inputs_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const [i, ts] of ['2026-10-02 10:00:00', '2026-10-03 10:00:00', '2026-10-04 10:00:00'].entries()) {
      decision.run(`d${i}`, `w${i}`, 'implement', 'claude-code', 'r', 'm', 'r', 'm', 'champion', 'no evidence', '{"candidates":[]}', ts);
    }
    decision.run('d3', 'w3', 'implement', 'claude-code', 'r', 'm', 'r', 'm', 'override', 'one candidate', '{"candidates":[{"route":"r"}]}', '2026-10-06 10:00:00');
  } finally {
    db.close();
  }
  return { root, dataDir, landingDir, brainDb, files: [path.join(dataDir, 'core.db'), path.join(dataDir, 'usage.db'), brainDb] };
}

function spawnCli(extra) {
  return spawnSync(process.execPath, [
    CLI, '--since', SINCE, '--until', UNTIL,
    '--data-dir', tree.dataDir, '--landing-dir', tree.landingDir, '--brain-db', tree.brainDb,
    ...extra,
  ], { env: { ...process.env, HOME: tree.root }, encoding: 'utf8' });
}

/** Bare `--json`: the JSON document itself is on stdout. Caller asserts the exit code. */
function runJsonStdout(extra = []) {
  const result = spawnCli(['--json', ...extra]);
  let parsed = null;
  try { parsed = JSON.parse(result.stdout); } catch { parsed = null; } /* expected: a non-zero run may still print its JSON */
  return { result, parsed };
}

/** `--json <file>`: the text tables stay on stdout and the JSON lands in the file. */
function runJsonFile(extra = []) {
  const jsonPath = path.join(tree.root, `census-${crypto.randomUUID()}.json`);
  const result = spawnCli(['--json', jsonPath, ...extra]);
  assert.equal(result.status, 0, result.stderr);
  return { result, jsonPath, parsed: JSON.parse(fs.readFileSync(jsonPath, 'utf8')) };
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function snapshot(files) {
  return files.map((file) => {
    const stat = fs.statSync(file);
    return `${path.basename(file)}:${stat.size}:${stat.mtimeMs}:${sha256(file)}`;
  });
}

test.before(() => {
  tree = buildFixture(fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-outcome-census-tables-')));
});
test.after(() => {
  if (tree) fs.rmSync(tree.root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * T8 grader cost by feature
 * ------------------------------------------------------------------ */

test('T8 prints calls=16 cost_usd_sum=0.4053 cost_usd_avg=0.0253 for the 16 grade rows', () => {
  const { result, parsed } = runJsonStdout([]);
  assert.equal(result.status, 0, result.stderr);

  assert.equal(parsed.grader_cost.length, 1);
  const row = parsed.grader_cost[0];
  assert.equal(row.feature, GRADE_FEATURE);
  assert.deepEqual(row.model_id, ['claude-opus-5-5']);
  assert.equal(row.calls, 16);
  assert.equal(row.cost_usd_sum, 0.4053);
  assert.equal(row.cost_usd_avg, 0.0253);
  assert.equal(row.input_tokens_avg, 5045);
  assert.equal(row.output_tokens_avg, 258);
  assert.equal(row.latency_ms_avg, 3807.5);
  assert.deepEqual(row.status, { success: 16 });
  // The writer writes metadata.escalated; it is 0 today.
  assert.equal(row.escalated, 0);

  const text = runJsonFile([]).result.stdout;
  assert.match(text, /^grader_cost: feature=delegate-outcome-grade model_id=claude-opus-5-5 calls=16 cost_usd_sum=0\.4053 cost_usd_avg=0\.0253 /m);
  assert.match(text, /^T8 grader cost by feature \(model_usage_ledger\)$/m);
});

test('T8 counts an escalated row when metadata says so, and says so when the ledger is absent', () => {
  const db = new DatabaseSync(tree.brainDb);
  try {
    db.prepare('INSERT INTO model_usage_ledger (id, feature, model_id, input_tokens, output_tokens, latency_ms, status, cost_usd, metadata, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('g-esc', GRADE_FEATURE, 'claude-opus-5-5', 100, 10, 100, 'success', 0.02, '{"escalated":1}', '2026-10-04 12:00:00');
  } finally { db.close(); }
  try {
    const { parsed } = runJsonStdout([]);
    const row = parsed.grader_cost.find((entry) => entry.feature === GRADE_FEATURE);
    assert.equal(row.calls, 17);
    assert.equal(row.escalated, 1);
  } finally {
    const cleanup = new DatabaseSync(tree.brainDb);
    try { cleanup.prepare("DELETE FROM model_usage_ledger WHERE id = 'g-esc'").run(); } finally { cleanup.close(); }
  }

  // A brain without the ledger table: T8 is null in JSON and the text says so.
  const bare = path.join(tree.root, 'brain-bare.db');
  const bareDb = new DatabaseSync(bare);
  bareDb.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT)');
  bareDb.close();
  const { result, parsed } = runJsonStdout(['--brain-db', bare]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parsed.grader_cost, null);
  assert.match(result.stdout, /"grader_cost": null/);
});

/* ------------------------------------------------------------------ *
 * T11 empty candidates and the fail flag
 * ------------------------------------------------------------------ */

test('T11 counts the 3 empty-candidate decisions and the flag exits 2 while inputs are empty', () => {
  const { result, parsed } = runJsonStdout([]);
  assert.equal(result.status, 0, result.stderr);
  const decisions = parsed.route_decisions;
  assert.equal(decisions.total, 4);
  assert.deepEqual(decisions.by_source, { champion: 3, override: 1 });
  assert.equal(decisions.with_empty_candidates, 3);
  assert.equal(decisions.with_empty_candidates_since, 3);
  assert.equal(decisions.candidates_since, null);
  assert.equal(decisions.measured_rows_in_window, MEASURED_N);

  const flagged = runJsonStdout(['--fail-on-empty-candidates']);
  assert.equal(flagged.result.status, 2, flagged.result.stderr);
  assert.match(flagged.result.stderr, /FAIL - route-decision inputs are empty/);
  assert.equal(flagged.parsed.route_decisions.with_empty_candidates_since, 3);

  // A --candidates-since later than every empty row leaves nothing to fail on, even with the flag.
  const cleared = runJsonStdout(['--fail-on-empty-candidates', '--candidates-since', CANDIDATES_SINCE]);
  assert.equal(cleared.result.status, 0, cleared.result.stderr);
  assert.equal(cleared.parsed.route_decisions.with_empty_candidates_since, 0);
  assert.equal(cleared.parsed.route_decisions.with_empty_candidates, 3);
  assert.equal(cleared.parsed.route_decisions.candidates_since, CANDIDATES_SINCE);

  // The sqlite TEXT spelling of the same moment is accepted too.
  const sqliteText = runJsonStdout(['--candidates-since', '2026-10-05 00:00:00']);
  assert.equal(sqliteText.result.status, 0, sqliteText.result.stderr);
  assert.equal(sqliteText.parsed.route_decisions.with_empty_candidates_since, 0);

  const text = runJsonFile([]).result.stdout;
  assert.match(text, /^route_decisions: total=4 by_source=champion 3 · override 1 with_empty_candidates=3 with_empty_candidates_since=3 measured_rows_in_window=10 candidates_since=\(none\)$/m);
  assert.match(text, /^T11 route decisions \(delegate_route_decisions, whole table\)$/m);
});

test('T11 is null without a decisions table and a bad --candidates-since is a usage error', () => {
  const bare = path.join(tree.root, 'brain-nodecisions.db');
  const bareDb = new DatabaseSync(bare);
  bareDb.close();
  const { result, parsed } = runJsonStdout(['--brain-db', bare]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parsed.route_decisions, null);
  assert.match(result.stdout, /"route_decisions": null/);

  const bad = spawnCli(['--candidates-since', 'sometime']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--candidates-since must be an ISO timestamp/);
});

/* ------------------------------------------------------------------ *
 * T10 report_chars percentiles
 * ------------------------------------------------------------------ */

test('T10 prints nearest-rank p10=100 p50=500 p90=900 over the 10 measured rows', () => {
  const { result, parsed } = runJsonFile([]);
  assert.deepEqual(parsed.report_chars.measured, { n: MEASURED_N, p10: 100, p50: 500, p90: 900 });
  assert.equal(parsed.report_chars.all.n, ALL_REPORT_CHARS.length);
  assert.equal(parsed.report_chars.p10_measured, 100);
  assert.match(result.stdout, /^report_chars_p10_measured=100$/m);
  assert.match(result.stdout, /^report_chars: measured n=10 p10=100 p50=500 p90=900 \| all n=12 /m);
});

test('T10 nearest-rank is the documented formula, and the non-delegate grader row is excluded', () => {
  const census = require('../bin/delegation-outcome-census.js');
  const sorted = [...MEASURED_REPORT_CHARS].sort((a, b) => a - b);
  assert.equal(census.nearestRank(sorted, 0.1), 100);
  assert.equal(census.nearestRank(sorted, 0.5), 500);
  assert.equal(census.nearestRank(sorted, 0.9), 900);
  assert.equal(census.nearestRank([], 0.5), null);
  // The fixture's kind='grader' row carries report_chars 1 and sufficient 1; neither table sees it.
  const { parsed } = runJsonFile([]);
  assert.equal(parsed.report_chars.all.n, ALL_REPORT_CHARS.length);
  assert.equal(parsed.agreement.grade_vs_label.n, MEASURED_N);
});

/* ------------------------------------------------------------------ *
 * T9 — grade vs label agreement
 * ------------------------------------------------------------------ */

test('T9 reports grade_vs_label n=10 agree=8 ratio=0.8 on the hand-computed fixture', () => {
  const { result, parsed } = runJsonFile([]);
  assert.deepEqual(parsed.agreement.grade_vs_label, { n: MEASURED_N, agree: 8, ratio: 0.8 });
  assert.match(result.stdout, /^grade_vs_label: n=10 agree=8 ratio=0\.8$/m);
  assert.match(result.stdout, /^T9 agreement \(helper_outcomes kind='delegate', window\)$/m);
});

test('T9 excludes rows outside the census window', () => {
  const outside = path.join(tree.root, 'brain-outside.db');
  fs.copyFileSync(tree.brainDb, outside);
  const db = new DatabaseSync(outside);
  try {
    // Push every delegate row past --until, so a window that closes before them excludes all of them.
    db.prepare("UPDATE helper_outcomes SET created_at = '2026-10-20 00:00:00' WHERE kind = 'delegate'").run();
  } finally { db.close(); }
  const result = spawnSync(process.execPath, [
    CLI, '--since', SINCE, '--until', '2026-10-05T00:00:00Z', '--data-dir', tree.dataDir,
    '--landing-dir', tree.landingDir, '--brain-db', outside, '--json',
  ], { env: { ...process.env, HOME: tree.root }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.agreement.grade_vs_label, { n: 0, agree: 0, ratio: null });
});

/* ------------------------------------------------------------------ *
 * verdict_json: n/a before schema v4, numbers after
 * ------------------------------------------------------------------ */

test('verdict_vs_* print n/a (schema < v4) without verdict_json and numbers with it', () => {
  const before = runJsonFile([]);
  assert.equal(before.parsed.agreement.verdict_column, false);
  assert.equal(before.parsed.agreement.verdict_vs_label, null);
  assert.equal(before.parsed.agreement.verdict_vs_grade, null);
  assert.match(before.result.stdout, /^verdict_vs_label: n\/a \(schema < v4\)$/m);
  assert.match(before.result.stdout, /^verdict_vs_grade: n\/a \(schema < v4\)$/m);

  // Add the new column and two verdicts on a COPY, so the read-only fixture stays untouched.
  const v4 = path.join(tree.root, 'brain-v4.db');
  fs.copyFileSync(tree.brainDb, v4);
  const db = new DatabaseSync(v4);
  try {
    db.exec('ALTER TABLE helper_outcomes ADD COLUMN verdict_json TEXT');
    // h0 (accepted, grade sufficient) agrees with 'pass'; h1 (reworked, grade insufficient) does not.
    db.prepare("UPDATE helper_outcomes SET verdict_json = '{\"verdict\":\"pass\"}' WHERE id = 'h0'").run();
    db.prepare("UPDATE helper_outcomes SET verdict_json = '{\"verdict\":\"pass\"}' WHERE id = 'h1'").run();
    db.prepare("UPDATE helper_outcomes SET verdict_json = '{\"verdict\":\"abstain\"}' WHERE id = 'h2'").run();
  } finally { db.close(); }

  const after = runJsonFile(['--brain-db', v4]);
  assert.equal(after.parsed.agreement.verdict_column, true);
  assert.deepEqual(after.parsed.agreement.verdict_vs_label, { n: 2, agree: 1, ratio: 0.5 });
  assert.deepEqual(after.parsed.agreement.verdict_vs_grade, { n: 2, agree: 1, ratio: 0.5 });
  assert.match(after.result.stdout, /^verdict_vs_label: n=2 agree=1 ratio=0\.5$/m);
  assert.match(after.result.stdout, /^verdict_vs_grade: n=2 agree=1 ratio=0\.5$/m);
});

/* ------------------------------------------------------------------ *
 * the CLI is read-only
 * ------------------------------------------------------------------ */

test('the open is mode=ro and a run changes no fixture byte, mtime or size', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  assert.match(source, /readOnly: true/);
  assert.match(source, /new DatabaseSync\(dbPath, \{ readOnly: true \}\)/);

  const before = snapshot(tree.files);
  const plain = spawnCli([]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(snapshot(tree.files), before, 'the census wrote to a database it only reads');
});

/* ------------------------------------------------------------------ *
 * CLI surface
 * ------------------------------------------------------------------ */

test('--json with no value prints the document to stdout; --brain is an alias for --brain-db', () => {
  const piped = spawnCli(['--json']);
  assert.equal(piped.status, 0, piped.stderr);
  const parsed = JSON.parse(piped.stdout);
  assert.ok(parsed.grader_cost && parsed.agreement && parsed.report_chars && parsed.route_decisions);
  assert.equal(piped.stdout.includes('T1 launches by'), false, 'a bare --json prints only the JSON');

  const alias = spawnCli(['--brain', tree.brainDb, '--json']);
  assert.equal(alias.status, 0, alias.stderr);
  assert.equal(JSON.parse(alias.stdout).grader_cost[0].calls, 16);
});
