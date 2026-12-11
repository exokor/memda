'use strict';

// bin/delegation-outcome-census.js. Integration tier -- it spawns the CLI. Everything runs on the
// SYNTHETIC fixture under tests-integration/fixtures/delegation-outcome-census/ (four mkdtemp'd
// SQLite files and a landing jobs dir). No real database is opened, no real transcript line is
// copied, and the CLI is spawned with HOME pointed at the temp tree so it cannot reach ~/.memda
// or ~/.codex.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const CLI = path.join(__dirname, '..', 'bin', 'delegation-outcome-census.js');
const census = require('../bin/delegation-outcome-census.js');
const fixture = require('./fixtures/delegation-outcome-census/fixture.js');

// Scan patterns: a uuid, an absolute home path, and the fixture's prompt/path sentinels.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-/;
const ABS_PATH_RE = /\/(Users|home)\//;

let tree = null;
let jsonPath = null;

function spawnCli(extra) {
  return spawnSync(process.execPath, [
    CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL,
    '--data-dir', tree.dataDir, '--landing-dir', tree.landingDir, '--brain-db', tree.brainDb,
    ...extra,
  ], { env: { ...process.env, HOME: tree.root }, encoding: 'utf8' });
}

function runJson(extra) {
  jsonPath = path.join(tree.root, `census-${Math.random().toString(16).slice(2)}.json`);
  const result = spawnCli(['--json', jsonPath, ...extra]);
  assert.equal(result.status, 0, result.stderr);
  return { result, parsed: JSON.parse(fs.readFileSync(jsonPath, 'utf8')) };
}

function snapshot(root) {
  const entries = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else entries.push(`${path.relative(root, full)}:${fs.statSync(full).size}`);
    }
  };
  walk(root);
  return entries.sort();
}

test.before(() => {
  tree = fixture.buildFixture(fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-outcome-census-')));
});
test.after(() => {
  if (tree) fs.rmSync(tree.root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 *  Rows equal the hand-computed fixture values
 * ------------------------------------------------------------------ */

test("T1-T5 equal the hand-computed values of the 12-worker fixture", () => {
  const { parsed } = runJson([]);

  assert.equal(parsed.window.since, fixture.SINCE);
  assert.equal(parsed.window.until, fixture.UNTIL);

  const t1 = parsed.t1_launches.map((row) => [row.agent, row.route, row.model, row.profile, row.task_class, row.launches].join('|'));
  assert.deepEqual(t1.slice().sort(), [...fixture.EXPECTED.t1].sort());
  assert.equal(parsed.t1_launches.reduce((sum, row) => sum + row.launches, 0), 12);

  const t2 = parsed.t2_cost.map((row) => [row.agent, row.model, row.profile, row.n, row.usd_micros, row.usd_p50, row.usd_p90, row.usd_mean, row.calls_p50, row.ctx_p50_per_call]);
  const key = (row) => `${row[0]}|${row[1]}|${row[2]}`;
  assert.deepEqual(t2.slice().sort((a, b) => key(a).localeCompare(key(b))), [...fixture.EXPECTED.t2].sort((a, b) => key(a).localeCompare(key(b))));

  const t3 = parsed.t3_terminal.map((row) => [row.agent, row.model, row.profile, row.n, row.terminal, row.failure_class, row.resume_depth]);
  assert.deepEqual(t3.slice().sort((a, b) => key(a).localeCompare(key(b))), [...fixture.EXPECTED.t3].sort((a, b) => key(a).localeCompare(key(b))));

  const t4 = parsed.t4_labels.map((row) => [row.route, row.model, row.task_class, row.n, row.accepted, row.reworked, row.redone, row.failed, row.unmeasured]);
  const t4Key = (row) => `${row[0]}|${row[1]}|${row[2]}`;
  assert.deepEqual(t4.slice().sort((a, b) => t4Key(a).localeCompare(t4Key(b))), [...fixture.EXPECTED.t4].sort((a, b) => t4Key(a).localeCompare(t4Key(b))));

  const t5 = parsed.t5_lead.map((row) => [row.lead_agent, row.delegating_prompts, row.lead_usd_p50, row.lead_usd_p90, row.workers_per_prompt_p50, row.workers_per_prompt_p90]);
  assert.deepEqual(t5.slice().sort(), [...fixture.EXPECTED.t5].sort());
});

test('the text output carries the same tables', () => {
  const { result } = runJson([]);
  const out = result.stdout;
  for (const header of ['T1 launches by (agent, route, model, profile, task_class)', 'T2 worker $ per launch', 'T3 terminal status', 'T4 labels per (route, model, class)', 'T5 lead $ per delegating prompt']) {
    assert.equal(out.includes(header), true, `missing: ${header}`);
  }
  assert.match(out, /^codex\s+portkey-int-codex-deepseek\s+deepseek-v4p1-flash\s+implementation\s+implement\s+3$/m);
  assert.match(out, /T4 landed jobs in window: 1 landed \/ 2 submitted/);
  assert.match(out, /T5 lead \$ per delegating prompt/);
  assert.match(out, /^claude\s+4\s+\$2\.000\s+\$3\.000\s+1 \/ 2$/m);
  assert.match(out, /^codex\s+3\s+\$2\.000\s+\$2\.000\s+2 \/ 2$/m);
});

/* ------------------------------------------------------------------ *
 * Worker $ equals an independent SUM(cost_micros)
 * ------------------------------------------------------------------ */

test('T2 worker $ equals an independent SUM(cost_micros) over the matched provider sessions', () => {
  const { parsed } = runJson([]);
  const db = new DatabaseSync(path.join(tree.dataDir, 'usage.db'), { readOnly: true });
  let independentMicros = 0;
  let independentCalls = 0;
  try {
    const row = db.prepare('SELECT SUM(cost_micros) AS micros, COUNT(*) AS calls FROM usage_calls WHERE session_id IN (SELECT value FROM json_each(?))')
      .get(JSON.stringify(fixture.providerSessionIds));
    independentMicros = Number(row.micros);
    independentCalls = Number(row.calls);
  } finally {
    db.close();
  }
  assert.equal(independentMicros, fixture.EXPECTED.t2UsdMicrosTotal);
  assert.equal(independentCalls, fixture.EXPECTED.t2CallCountTotal);
  assert.equal(parsed.t2_cost.reduce((sum, row) => sum + row.usd_micros, 0), independentMicros);
  assert.equal(parsed.t2_cost.reduce((sum, row) => sum + row.calls_p50, 0) > 0, true);
});

/* ------------------------------------------------------------------ *
 *  Lists the identity with no tariff row
 * ------------------------------------------------------------------ */

test('T7 lists exactly the model id without a tariff row', () => {
  const { result, parsed } = runJson([]);
  assert.equal(parsed.t7_tariff.table, true);
  assert.deepEqual(parsed.t7_tariff.identities, fixture.EXPECTED.t7);
  assert.match(result.stdout, /^T7 identities without a tariff row: glm-5-3$/m);
  assert.equal(result.stdout.includes('T7: no tariff table'), false);
});

test('T7 says so when no database carries the tariff table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-outcome-census-notariff-'));
  try {
    const empty = new DatabaseSync(path.join(dir, 'usage.db'));
    empty.close();
    const usageDb = new DatabaseSync(path.join(dir, 'usage.db'), { readOnly: true });
    try {
      assert.deepEqual(census.readTariffModels({ dataDir: dir }, usageDb, null), { covered: new Set(), table: false });
    } finally {
      usageDb.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * Route decisions (brain DB)
 * ------------------------------------------------------------------ */

test('T6 counts delegate_route_decisions by source, and says so when the table is absent', () => {
  const withBrain = runJson([]);
  assert.deepEqual(withBrain.parsed.t6_decisions, fixture.EXPECTED.t6);
  assert.match(withBrain.result.stdout, /^T6 route decisions by source: champion 2 · override 1$/m);

  // The same fixture without --brain-db: the section says there is nothing to read.
  const noBrain = spawnSync(process.execPath, [
    CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL, '--data-dir', tree.dataDir, '--landing-dir', tree.landingDir,
  ], { env: { ...process.env, HOME: tree.root }, encoding: 'utf8' });
  assert.equal(noBrain.status, 0, noBrain.stderr);
  assert.match(noBrain.stdout, /^T6: no decisions table$/m);
});

/* ------------------------------------------------------------------ *
 * Stored delegate labels (helper_outcomes) vs the proxy
 * ------------------------------------------------------------------ */

test('T4 reads the stored v3 labels from helper_outcomes when --brain-db carries them', () => {
  // The fixture's own brain.db has no helper_outcomes, so the census falls back to the worker_sessions
  // proxy there (asserted below). Copy it and add the table writes, keyed by worker_id.
  const labelsDb = path.join(tree.root, 'brain-labels.db');
  fs.copyFileSync(tree.brainDb, labelsDb);
  const db = new DatabaseSync(labelsDb);
  const rows = [
    // [worker index in fixture.WORKERS, label, landed]
    [0, 'accepted', 1],
    [1, 'redone', 0],
    [2, 'failed', null],
    [4, 'reworked', 1],
    [11, '', 'not-a-label'], // an unknown/open label is unmeasured, never a sixth bucket
  ];
  try {
    db.exec(`CREATE TABLE helper_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, worker_id TEXT NOT NULL DEFAULT '',
      label TEXT, landed INTEGER, created_at TEXT NOT NULL DEFAULT ''
    )`);
    const insert = db.prepare('INSERT INTO helper_outcomes (kind, worker_id, label, landed) VALUES (?, ?, ?, ?)');
    for (const [index, label, landed] of rows) insert.run('delegate', fixture.WORKERS[index].id, label, landed);
    // A non-delegate row with the same worker_id must never leak into the census.
    insert.run('grader', fixture.WORKERS[0].id, 'accepted', 1);
  } finally {
    db.close();
  }

  const { result, parsed } = runJson(['--brain-db', labelsDb]);
  assert.deepEqual(parsed.t4_source, { source: 'helper_outcomes', n: rows.length });
  assert.match(result.stdout, new RegExp(`^T4 source: helper_outcomes \\(n=${rows.length}\\)$`, 'm'));

  // The buckets come from the ROWS, so accepted/redone — unreachable through the proxy — are 1/1,
  // and the three workers with no row plus the unknown label land in unmeasured.
  assert.equal(parsed.t4_labels.reduce((sum, row) => sum + row.n, 0), 12);
  const totals = (label) => parsed.t4_labels.reduce((sum, row) => sum + row[label], 0);
  assert.equal(totals('accepted'), 1);
  assert.equal(totals('reworked'), 1);
  assert.equal(totals('redone'), 1);
  assert.equal(totals('failed'), 1);
  assert.equal(totals('unmeasured'), 8);
  // `landed` rides the same rows (only the two landed=1 rows count).
  assert.equal(parsed.t4_labels.reduce((sum, row) => sum + row.landed, 0), 2);
  assert.equal(parsed.t4_labels.find((row) => row.route === 'portkey-int-claude-deepseek' && row.task_class === 'implement').landed, 1);
});

test('T4 falls back to the worker_sessions proxy when the brain has no helper_outcomes', () => {
  const { result, parsed } = runJson([]);
  assert.deepEqual(parsed.t4_source, { source: 'worker_sessions', n: 0 });
  assert.match(result.stdout, /^T4 source: worker_sessions proxy$/m);
  // The proxy can only ever decide failed/reworked/unmeasured.
  assert.equal(parsed.t4_labels.reduce((sum, row) => sum + row.accepted + row.redone, 0), 0);
  const t4Key = (row) => `${row[0]}|${row[1]}|${row[2]}`;
  const rows = parsed.t4_labels.map((row) => [row.route, row.model, row.task_class, row.n, row.accepted, row.reworked, row.redone, row.failed, row.unmeasured]);
  assert.deepEqual(rows.slice().sort((a, b) => t4Key(a).localeCompare(t4Key(b))), [...fixture.EXPECTED.t4].sort((a, b) => t4Key(a).localeCompare(t4Key(b))));
});

/* ------------------------------------------------------------------ *
 * No uuid, no absolute path, no prompt text
 * ------------------------------------------------------------------ */

test('neither text nor JSON output carries a uuid, a home path or prompt text', () => {
  const { result, parsed } = runJson([]);
  const json = fs.readFileSync(jsonPath, 'utf8');
  for (const [name, text] of [['stdout', result.stdout], ['json', json]]) {
    assert.equal(UUID_RE.test(text), false, `${name} carries a uuid`);
    assert.equal(ABS_PATH_RE.test(text), false, `${name} carries an absolute home path`);
    assert.equal(text.includes(fixture.PROMPT_SENTINEL), false, `${name} carries prompt text`);
    assert.equal(text.includes(fixture.PATH_SENTINEL), false, `${name} carries a transcript path`);
    assert.equal(text.includes(fixture.CLAUDE_LEAD), false, `${name} carries a lead session id`);
    assert.equal(text.includes(fixture.CODEX_LEAD), false, `${name} carries a lead session id`);
    for (const worker of fixture.WORKERS) {
      assert.equal(text.includes(worker.id), false, `${name} carries a worker session id`);
    }
  }
  // ...and the sentinels really are in the fixture, so the assertions above are not vacuous.
  const probe = new DatabaseSync(path.join(tree.dataDir, 'usage.db'), { readOnly: true });
  try {
    assert.equal(probe.prepare('SELECT COUNT(*) AS n FROM usage_prompts WHERE preview LIKE ?').get(`%${fixture.PROMPT_SENTINEL}%`).n > 0, true);
    assert.equal(probe.prepare('SELECT COUNT(*) AS n FROM usage_files WHERE source_path = ?').get(fixture.PATH_SENTINEL).n, 1);
  } finally {
    probe.close();
  }
});

/* ------------------------------------------------------------------ *
 * Read-only
 * ------------------------------------------------------------------ */

test('every database is opened read-only and the tool writes nothing but --json', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  assert.match(source, /readOnly: true/);
  assert.match(source, /new DatabaseSync\(dbPath, \{ readOnly: true \}\)/);

  const db = census.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  try {
    assert.throws(() => db.prepare("INSERT INTO usage_files (file_id, source_path, provider) VALUES (99, '/nope', 'codex')").run());
  } finally {
    db.close();
  }
  const after = census.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  try {
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM usage_files').get().n, 1);
  } finally {
    after.close();
  }

  const before = snapshot(tree.root);
  const plain = spawnCli([]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(snapshot(tree.root), before, 'a run without --json writes no file');
});

/* ------------------------------------------------------------------ *
 * CLI surface
 * ------------------------------------------------------------------ */

test('--help prints usage and exits 0; an unknown flag exits 2', () => {
  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: node bin\/delegation-outcome-census\.js --since <ISO> --until <ISO>/);
  assert.match(help.stdout, /T7 identities without a tariff row/);

  const bad = spawnSync(process.execPath, [CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL, '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown option --nope/);

  const missing = spawnSync(process.execPath, [CLI, '--since', fixture.SINCE], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--until is required/);

  const badDate = spawnSync(process.execPath, [CLI, '--since', 'yesterday', '--until', fixture.UNTIL], { encoding: 'utf8' });
  assert.equal(badDate.status, 2);
  assert.match(badDate.stderr, /--since must be an ISO timestamp/);
});

test('readLaunches joins the Codex worker that has no core parent through usage_delegations', () => {
  const coreDb = census.openReadOnlyDb(path.join(tree.dataDir, 'core.db'));
  const usageDb = census.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  const args = { w0: fixture.W0, w1: Date.parse(fixture.UNTIL) };
  try {
    const launches = census.readLaunches(coreDb, usageDb, args);
    assert.equal(launches.length, 12);
    const byId = new Map(launches.map((launch) => [launch.ctmSessionId, launch]));
    const parentless = byId.get('10000000-0000-4000-8000-000000000012');
    assert.ok(parentless, 'the parentless Codex-launched worker is present');
    assert.equal(parentless.leadSessionId, fixture.CODEX_LEAD, 'its lead edge comes from usage_delegations');
    // A Codex worker's ledger key is its runtime_json.providerThreadId, not its ctm id.
    assert.equal(byId.get('10000000-0000-4000-8000-000000000005').providerSessionId, '01a00000-0000-7000-8000-000000000005');
    assert.equal(byId.get('10000000-0000-4000-8000-000000000001').providerSessionId, '10000000-0000-4000-8000-000000000001');
  } finally {
    coreDb.close();
    usageDb.close();
  }
});
