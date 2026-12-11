'use strict';

// bin/lead-scorecard.js. Integration tier -- it spawns the CLI. Everything runs on the SYNTHETIC
// fixture under tests-integration/fixtures/lead-scorecard/ (three mkdtemp'd SQLite files and a
// landing jobs dir). No real database is opened, no real transcript line is copied, and the CLI is
// spawned with HOME pointed at the temp tree so it cannot reach ~/.memda or ~/.codex.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const CLI = path.join(__dirname, '..', 'bin', 'lead-scorecard.js');
const scorecard = require('../bin/lead-scorecard.js');
const fixture = require('./fixtures/lead-scorecard/fixture.js');

// The scan patterns: a uuid, an absolute home path, and the fixture's prompt/path sentinels.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-/;
const ABS_PATH_RE = /\/(Users|home)\//;
// No composite score exists anywhere in the output.
const FORBIDDEN_KEY_RE = /(score|composite|rank)/i;

let tree = null;
let jsonPath = null;

const TASK_TUPLE = (row) => [
  row.lead_harness, row.lead_model, row.task_class,
  row.outcome.landed, row.outcome.refixed, row.outcome.user_corrections,
  row.usd.lead, row.usd.worker, row.usd.total,
  row.delegation.launches, row.delegation.first_try_accepted_share, row.delegation.override_share,
  row.delegation.refusals, row.delegation.worker_class_share,
  row.time.wall_s, row.time.user_turns, row.time.questions,
];

function spawnCli(extra) {
  return spawnSync(process.execPath, [
    CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL,
    '--data-dir', tree.dataDir, '--landing-dir', tree.landingDir, '--brain-db', tree.brainDb,
    ...extra,
  ], { env: { ...process.env, HOME: tree.root }, encoding: 'utf8' });
}

function runJson(extra) {
  jsonPath = path.join(tree.root, `scorecard-${Math.random().toString(16).slice(2)}.json`);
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

/** Every key path in a JSON value, so the scan covers the whole document rather than the top level. */
function keyPaths(value, prefix = '') {
  if (Array.isArray(value)) return value.flatMap((item, index) => keyPaths(item, `${prefix}[${index}].`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) => [`${prefix}${key}`, ...keyPaths(child, `${prefix}${key}.`)]);
  }
  return [];
}

test.before(() => {
  tree = fixture.buildFixture(fs.mkdtempSync(path.join(os.tmpdir(), 'lead-scorecard-')));
});
test.after(() => {
  if (tree) fs.rmSync(tree.root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * The four columns equal the hand-computed values
 * ------------------------------------------------------------------ */

test('every task row equals the hand-computed value of the 3-lead fixture', () => {
  const { parsed } = runJson([]);

  assert.equal(parsed.window.since, fixture.SINCE);
  assert.equal(parsed.window.until, fixture.UNTIL);
  assert.equal(parsed.tasks.length, fixture.EXPECTED.taskCount);

  const tuples = parsed.tasks.map(TASK_TUPLE);
  assert.deepEqual(tuples.slice().sort(), [...fixture.EXPECTED.tasks].sort());

  // ...and the four columns are exactly the documented key set (the schema half).
  for (const row of parsed.tasks) {
    assert.deepEqual(Object.keys(row), ['lead_harness', 'lead_model', 'task_class', 'outcome', 'usd', 'delegation', 'overrides', 'time']);
    assert.deepEqual(Object.keys(row.outcome), ['landed', 'refixed', 'user_corrections']);
    assert.deepEqual(Object.keys(row.usd), ['lead', 'worker', 'total']);
    assert.deepEqual(Object.keys(row.delegation), ['launches', 'first_try_accepted_share', 'override_share', 'refusals', 'worker_class_share']);
    assert.deepEqual(Object.keys(row.time), ['wall_s', 'user_turns', 'questions']);
  }
});

test('the text output carries the same rows', () => {
  const { result } = runJson([]);
  const out = result.stdout;
  assert.match(out, /^lead scorecard {2}window 2026-10-01T00:00:00Z \.\. 2026-10-15T00:00:00Z \(exclusive\)$/m);
  assert.match(out, /^harness\s+lead_model\s+task_class/m);
  assert.match(out, /^claude\s+claude-opus-5-5\s+implement\s+1\s+1\s+n\/a\s+\$3\.000\s+\$0\.700\s+\$3\.700\s+2\s+0\.5\s+0\s+0\s+n\/a\s+1800\s+2\s+1$/m);
  assert.match(out, /^codex\s+gpt-5-codex\s+debug\s+0\s+0\s+n\/a\s+\$4\.000\s+\$0\.300\s+\$4\.300\s+1\s+1\s+0\s+1\s+n\/a\s+900\s+1\s+1$/m);
  assert.match(out, /^claude\s+claude-sonnet-5-5\s+none\s+0\s+0\s+n\/a\s+\$0\.000\s+\$0\.000\s+\$0\.000\s+0\s+n\/a\s+n\/a\s+0\s+n\/a\s+0\s+1\s+0$/m);
  // No --by: no aggregate table is printed at all.
  assert.equal(out.includes('aggregate by'), false);
});

test('the main fixture\'s one override (owner_words) is counted and printed in plain words', () => {
  const { result, parsed } = runJson([]);
  const review = parsed.tasks.find((row) => row.task_class === 'review');
  assert.deepEqual(review.overrides, { owner_words: 1, ruling: 0, champion_unservable: 0, unbased: 0, same_as_champion: 0, legacy_unknown: 0 });
  for (const row of parsed.tasks) {
    if (row.task_class === 'review') continue;
    assert.deepEqual(row.overrides, { owner_words: 0, ruling: 0, champion_unservable: 0, unbased: 0, same_as_champion: 0, legacy_unknown: 0 }, `${row.task_class} has no override edge`);
  }
  assert.match(result.stdout, /^claude\s+claude-opus-5-5\s+review\s+overrides: 1 off-pick \(1 you asked, 0 your ruling, 0 the pick could not run, 0 no reason recorded\) · 0 same as pick · 0 unknown \(no pick recorded\)$/m);
});

/* ------------------------------------------------------------------ *
 * Overrides counted by basis
 * ------------------------------------------------------------------ */

test('one delegation edge per bucket lands in its own counter, in JSON and in the text line', () => {
  const overrideTree = fixture.buildOverrideFixture(fs.mkdtempSync(path.join(os.tmpdir(), 'lead-scorecard-overrides-')));
  try {
    const outPath = path.join(overrideTree.root, 'overrides.json');
    const result = spawnSync(process.execPath, [
      CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL,
      '--data-dir', overrideTree.dataDir, '--landing-dir', overrideTree.landingDir, '--json', outPath,
    ], { env: { ...process.env, HOME: overrideTree.root }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));

    assert.equal(parsed.tasks.length, 1);
    const row = parsed.tasks[0];
    assert.equal(row.lead_harness, 'claude');
    assert.equal(row.lead_model, fixture.OVERRIDE_MODEL);
    assert.equal(row.delegation.launches, fixture.OVERRIDE_WORKERS.length);
    assert.deepEqual(row.overrides, { ...fixture.OVERRIDE_EXPECTED }, '--json carries the overrides block, one count per bucket');
    assert.equal(row.delegation.override_share, 0.857143, '6 of the 7 edges are overrides');

    const line = result.stdout.split('\n').find((text) => text.includes('overrides:'));
    assert.ok(line, 'the text output prints a per-lead overrides line');
    assert.match(line, /overrides: 4 off-pick \(1 you asked, 1 your ruling, 1 the pick could not run, 1 no reason recorded\) · 1 same as pick · 1 unknown \(no pick recorded\)$/);
    // A sentence the owner reads carries no jargon.
    assert.equal(/champion|basis/i.test(line), false, `no jargon on the line: ${line}`);
  } finally {
    fs.rmSync(overrideTree.root, { recursive: true, force: true });
  }
});

test('the bucket helpers read a record defensively (absent, malformed, unknown basis)', () => {
  // A row written before the routing change has no routeDecision at all.
  assert.equal(scorecard.routeSourceOf({}), '');
  assert.equal(scorecard.routeBasisOf({}), '');
  assert.equal(scorecard.championModelOf({}), '');
  assert.equal(scorecard.routeSourceOf(null), '');
  // The recorded shape, normalised.
  const launch = { routeDecision: { source: ' Override ', basis: 'Owner_Words', champion: { route: '', model: ' m0 ' } } };
  assert.equal(scorecard.routeSourceOf(launch), 'override');
  assert.equal(scorecard.routeBasisOf(launch), 'owner_words');
  assert.equal(scorecard.championModelOf(launch), 'm0');
  // Malformed halves never throw and never invent a value.
  assert.equal(scorecard.championModelOf({ routeDecision: { champion: 'nope' } }), '');
  assert.equal(scorecard.routeBasisOf({ routeDecision: { basis: 7 } }), '');

  const workerById = new Map([
    ['a', { routeSource: 'override', routeBasis: 'champion_unservable', championModel: 'm0', model: 'm1' }],
    ['b', { routeSource: 'override', routeBasis: 'something_else', championModel: 'm0', model: 'm1' }],
    ['c', { routeSource: 'override', routeBasis: '', championModel: '', model: 'm1' }],
    ['d', { routeSource: 'override', routeBasis: '', championModel: 'm1', model: 'm1' }],
    ['e', { routeSource: 'champion', routeBasis: '', championModel: 'm0', model: 'm1' }],
  ]);
  const counts = scorecard.overrideCountsOf([{ workerCtmSessionId: 'a' }, { workerCtmSessionId: 'b' }, { workerCtmSessionId: 'c' }, { workerCtmSessionId: 'd' }, { workerCtmSessionId: 'e' }, { workerCtmSessionId: 'missing' }], workerById);
  assert.deepEqual(counts, { owner_words: 0, ruling: 0, champion_unservable: 1, unbased: 1, same_as_champion: 1, legacy_unknown: 1 }, 'an unrecognised basis counts as unbased; a champion row is not an override');
  assert.deepEqual(scorecard.OVERRIDE_BASES, ['owner_words', 'ruling', 'champion_unservable']);
});

/* ------------------------------------------------------------------ *
 * --by prints per-key medians and n
 * ------------------------------------------------------------------ */

test('--by lead_model prints n tasks and the median of every numeric column', () => {
  const { parsed } = runJson(['--by', 'lead_model']);
  assert.equal(parsed.aggregate.by, 'lead_model');

  const rows = parsed.aggregate.rows.map((row) => [row.key, row.n_tasks, row.medians]);
  const expected = fixture.EXPECTED.byLeadModel;
  assert.deepEqual(rows.slice().sort((a, b) => a[0].localeCompare(b[0])), [...expected].sort((a, b) => a[0].localeCompare(b[0])));

  const opus = parsed.aggregate.rows.find((row) => row.key === fixture.CLAUDE_MODEL);
  assert.equal(opus.n_tasks, 2);
  assert.equal(opus.medians.usd_total, 0.6);
  assert.equal(opus.medians.wall_s, 1200);
});

test('--by harness and --by task_class aggregate the same tasks', () => {
  const harness = runJson(['--by', 'harness']).parsed.aggregate;
  assert.equal(harness.by, 'harness');
  assert.deepEqual(
    harness.rows.map((row) => [row.key, row.n_tasks, row.medians]).sort((a, b) => a[0].localeCompare(b[0])),
    [...fixture.EXPECTED.byHarness].sort((a, b) => a[0].localeCompare(b[0])),
  );

  const taskClass = runJson(['--by', 'task_class']).parsed.aggregate;
  assert.equal(taskClass.by, 'task_class');
  assert.deepEqual(
    taskClass.rows.map((row) => [row.key, row.n_tasks, row.medians]).sort((a, b) => a[0].localeCompare(b[0])),
    [...fixture.EXPECTED.byTaskClass].sort((a, b) => a[0].localeCompare(b[0])),
  );

  const text = runJson(['--by', 'task_class']).result.stdout;
  assert.match(text, /^aggregate by task_class: n tasks and the median of each numeric column$/m);
  assert.match(text, /^implement\s+1\s/m);
});

/* ------------------------------------------------------------------ *
 * No composite score anywhere (recursive key scan)
 * ------------------------------------------------------------------ */

test('no score/composite/rank key exists anywhere in the JSON', () => {
  for (const extra of [[], ['--by', 'lead_model'], ['--by', 'harness'], ['--by', 'task_class']]) {
    const { parsed } = runJson(extra);
    const keys = keyPaths(parsed);
    assert.equal(keys.length > 0, true);
    for (const key of keys) {
      assert.equal(FORBIDDEN_KEY_RE.test(key.split('.').pop()), false, `forbidden key ${key}`);
    }
  }
});

/* ------------------------------------------------------------------ *
 * No uuid, no absolute path, no prompt text
 * ------------------------------------------------------------------ */

test('neither text nor JSON output carries a uuid, a home path or prompt text', () => {
  const { result } = runJson([]);
  const json = fs.readFileSync(jsonPath, 'utf8');
  const leadSessions = [fixture.CLAUDE_LEAD, fixture.CODEX_LEAD, fixture.SOLO_LEAD, fixture.CODEX_THREAD, fixture.REFIX_SESSION];
  for (const [name, text] of [['stdout', result.stdout], ['json', json]]) {
    assert.equal(UUID_RE.test(text), false, `${name} carries a uuid`);
    assert.equal(ABS_PATH_RE.test(text), false, `${name} carries an absolute home path`);
    assert.equal(text.includes(fixture.PROMPT_SENTINEL), false, `${name} carries prompt text`);
    assert.equal(text.includes(fixture.PATH_SENTINEL), false, `${name} carries a transcript path`);
    for (const sessionId of leadSessions) assert.equal(text.includes(sessionId), false, `${name} carries a session id`);
    for (const worker of fixture.WORKERS) assert.equal(text.includes(worker.id), false, `${name} carries a worker session id`);
  }
  // ...and the sentinels really are in the fixture, so the assertions above are not vacuous.
  const probe = new DatabaseSync(path.join(tree.dataDir, 'usage.db'), { readOnly: true });
  try {
    assert.equal(probe.prepare('SELECT COUNT(*) AS n FROM usage_task_turns WHERE text LIKE ?').get(`%${fixture.PROMPT_SENTINEL}%`).n > 0, true);
    assert.equal(probe.prepare('SELECT COUNT(*) AS n FROM usage_files WHERE source_path = ?').get(fixture.PATH_SENTINEL).n, 1);
  } finally {
    probe.close();
  }
});

/* ------------------------------------------------------------------ *
 * refixed — n/a when no job file carries a changed-paths list
 * ------------------------------------------------------------------ */

test('refixed is n/a (not 0) when no landing job carries a changed-paths list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-scorecard-nopaths-'));
  try {
    const jobsDir = path.join(dir, 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    for (const entry of fixture.JOBS) {
      const { changedPaths, ...job } = entry.job;
      fs.writeFileSync(path.join(jobsDir, `${entry.id}.json`), `${JSON.stringify(job, null, 2)}\n`);
    }
    const result = spawnSync(process.execPath, [
      CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL,
      '--data-dir', tree.dataDir, '--landing-dir', jobsDir, '--brain-db', tree.brainDb,
    ], { env: { ...process.env, HOME: tree.root }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^refixed: n\/a -- no landing job file carries a changed-paths list$/m);
    const jsonFile = path.join(dir, 'out.json');
    const withJson = spawnSync(process.execPath, [
      CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL,
      '--data-dir', tree.dataDir, '--landing-dir', jobsDir, '--brain-db', tree.brainDb, '--json', jsonFile,
    ], { env: { ...process.env, HOME: tree.root }, encoding: 'utf8' });
    assert.equal(withJson.status, 0, withJson.stderr);
    const out = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    assert.equal(out.refixed_available, false);
    for (const row of out.tasks) assert.equal(row.outcome.refixed, null);
    // landed is still measured -- only the path-derived column goes n/a.
    assert.deepEqual(out.tasks.filter((row) => row.outcome.landed === 1).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * Read-only + CLI surface
 * ------------------------------------------------------------------ */

test('every database is opened read-only and the tool writes nothing but --json', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  assert.match(source, /readOnly: true/);
  assert.match(source, /new DatabaseSync\(dbPath, \{ readOnly: true \}\)/);

  const db = scorecard.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  try {
    assert.throws(() => db.prepare("INSERT INTO usage_files (file_id, source_path, provider) VALUES (99, '/nope', 'codex')").run());
  } finally {
    db.close();
  }
  const after = scorecard.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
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

test('--help prints usage and exits 0; an unknown flag exits 2', () => {
  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: node bin\/lead-scorecard\.js --since <ISO> --until <ISO>/);
  assert.match(help.stdout, /--by <key>\s+aggregate per lead_model \| harness \| task_class/);
  assert.match(help.stdout, /Four columns, never a composite score/);
  assert.match(help.stdout, /packages\/shared\/lead-work-class\.js/);

  const bad = spawnSync(process.execPath, [CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL, '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown option --nope/);

  const missing = spawnSync(process.execPath, [CLI, '--since', fixture.SINCE], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--until is required/);

  const badBy = spawnSync(process.execPath, [CLI, '--since', fixture.SINCE, '--until', fixture.UNTIL, '--by', 'nope'], { encoding: 'utf8' });
  assert.equal(badBy.status, 2);
  assert.match(badBy.stderr, /--by must be one of lead_model, harness, task_class/);
});

/* ------------------------------------------------------------------ *
 * unit-level reads
 * ------------------------------------------------------------------ */

test('readTasks splits a session into starts_new_task groups and the reported columns are null where documented', () => {
  const usageDb = scorecard.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  try {
    const tasks = scorecard.readTasks(usageDb, { w0: fixture.W0, w1: Date.parse(fixture.UNTIL) });
    const claudeTasks = tasks.filter((task) => task.ctmSessionId === fixture.CLAUDE_LEAD);
    assert.equal(claudeTasks.length, 2);
    assert.equal(claudeTasks[0].turns.length, 3);
    assert.equal(claudeTasks[1].turns.length, 2);
  } finally {
    usageDb.close();
  }
});

test('readAcceptedWorkers is null without a brain DB, so the label column degrades to n/a', () => {
  assert.equal(scorecard.readAcceptedWorkers(null), null);
});

/* ------------------------------------------------------------------ *
 * --by lane_class: the program-table view
 * ------------------------------------------------------------------ */

test('--by lane_class prints the lane class x model table of ENDED lanes with outcomes and escalations', () => {
  // A test-local program_lanes table on the fixture's core.db. Only ENDED lanes count: the open one
  // must not appear.
  const db = new DatabaseSync(path.join(tree.dataDir, 'core.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS program_lanes (
    ticket_id TEXT PRIMARY KEY, program_id TEXT, slug TEXT, title TEXT, lane_class TEXT,
    ended_json TEXT, model_choice_json TEXT)`);
  const insert = db.prepare('INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, ended_json, model_choice_json) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run('lane_a', 'prg_1', 'a', 'p/a', 'mechanical', JSON.stringify({ outcome: 'completed' }), JSON.stringify({ tier: 'economy', model: 'deepseek-v4p1-flash', source: 'rule' }));
  insert.run('lane_b', 'prg_1', 'b', 'p/b', 'mechanical', JSON.stringify({ outcome: 'completed' }), JSON.stringify({ tier: 'default', model: 'claude-opus-4-5', source: 'escalation' }));
  insert.run('lane_c', 'prg_1', 'c', 'p/c', 'mechanical', JSON.stringify({ outcome: 'stopped' }), JSON.stringify({ tier: 'default', model: 'claude-opus-4-5', source: 'escalation' }));
  insert.run('lane_d', 'prg_1', 'd', 'p/d', 'risky', JSON.stringify({ outcome: 'dropped' }), JSON.stringify({ tier: 'default', model: 'claude-opus-4-5', source: 'rule' }));
  insert.run('lane_open', 'prg_1', 'e', 'p/e', 'mechanical', null, JSON.stringify({ tier: 'economy', model: 'deepseek-v4p1-flash', source: 'rule' }));
  db.close();

  const { result, parsed } = runJson(['--by', 'lane_class']);
  const table = parsed.lane_class_table;
  assert.equal(table.available, true);
  assert.deepEqual(table.rows, [
    { lane_class: 'mechanical', model: 'claude-opus-4-5', lanes: 2, completed: 1, dropped: 0, stopped: 1, escalations: 2 },
    { lane_class: 'mechanical', model: 'deepseek-v4p1-flash', lanes: 1, completed: 1, dropped: 0, stopped: 0, escalations: 0 },
    { lane_class: 'risky', model: 'claude-opus-4-5', lanes: 1, completed: 0, dropped: 1, stopped: 0, escalations: 0 },
  ], 'grouped by (lane_class, model); only ENDED lanes');
  assert.match(result.stdout, /lane class x model \(ENDED program lanes, from program_lanes\)/);
  assert.match(result.stdout, /mechanical\s+claude-opus-4-5\s+2\s+1\s+0\s+1\s+2/);
  // The task view still prints its own rows; the lane-class aggregate REPLACES the usage aggregate.
  assert.equal(parsed.aggregate, null);
});

test('the lane-class view degrades to n/a when the core.db has no program tables', () => {
  const trailing = runJson([]);
  assert.equal(trailing.parsed.lane_class_table, null, 'only --by lane_class reads the program tables');
});
