'use strict';

// The offline bake-off CLI is driven END TO END against a synthetic
// brain built here in a temp file with the real `helper_outcomes` columns:
//
//   A 1,000-row brain with a planted logistic ground truth over 4 features and 3 task
//          classes; arms A/B/D run and B/D land within +-0.03 of the planted model's own test
//          AUC, A is below B; arm C runs with a `cmd:` stub writer and is asserted on rounds,
//          sha, forward passes, the val/test sentinel, and the malformed-reply round.
//   The brain's sha256 and mtime are unchanged, no file appears beside it, and every
//          file the run creates is under $XDG_STATE_HOME/ctm-memda/bakeoff/.
//   The run directory holds round-NN.prompt/reply/json for every round plus audit.json
//          with tool_free and rounds_failed.
//   --force on a 40-row brain reports underpowered: true with a CI per arm; a
//          single-class brain reports the AUC-undefined reason and fits nothing.
//   The FEATURE_SCHEMA leakage rule and the grade target's `sufficient` parsing.
//
// Nothing here calls a real model: arm C's writer is a temp script that reads the prompt on
// stdin and prints JSON on stdout.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const bakeoff = require('../bin/delegate-predictor-bakeoff.js');
const features = require('../lib/predictor/features.js');
const metrics = require('../lib/predictor/metrics.js');

const CLI_PATH = path.join(__dirname, '..', 'bin', 'delegate-predictor-bakeoff.js');
const CLASSES = ['implement', 'test-fix', 'debug'];
// The planted ground truth: y ~ Bernoulli(sigmoid(SCALE * sum_i COEFFICIENTS[i] * (x_i - MEANS[i])))
// over x = [log1p(report_chars), report_citation_rows, touched_paths_n, generation]. The
// centring keeps the classes balanced (a raw uncentred score would put logit ~ +11 and make
// every row positive, so AUC would be undefined); the scale keeps the planted AUC in the
// 0.8s — strong enough that B/D must learn it, not saturated enough to be a coin-flip-free
// certainty. Ranking is unchanged by per-feature positive scaling, so a writer that puts
// these coefficients on the STANDARDISED columns reproduces the same AUC.
const COEFFICIENTS = [1.0, 0.8, 1.0, -0.7];
const MEANS = [Math.log1p(200), 3, 5, 2];
const PLANTED_SCALE = 0.45;
const ROWS = 1000;
// Every row's created_at sits inside the CLI's window (the brain is recent, as a live one is).
const CLOCK_SPAN_MINUTES = 1060;
const FORWARD_PASSES = 3;
const MALFORMED_ROUND = 2;
// Planted in the id and facts_json of every VALIDATION and TEST row only: a prompt that
// contained any of those rows would carry the token, so grepping every saved prompt for it
// is the leakage check the acceptance criteria ask for. (A raw numeric feature value cannot
// serve here: the prompt carries STANDARDISED features, so a numeric sentinel is laundered
// by the train mean/std before it is printed — the id/text channel is the verbatim one.)
const SENTINEL = 'SENTINEL-VALTEST-9f3a';

function gaussian(rand) {
  const u = Math.max(rand(), Number.MIN_VALUE);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/** The planted logit of one feature vector — the ground truth both the labels and the
 * "what should a good arm score" check are computed from. */
function plantedScore(featureVector) {
  let logit = 0;
  for (let k = 0; k < 4; k++) logit += COEFFICIENTS[k] * (featureVector[k] - MEANS[k]);
  return PLANTED_SCALE * logit;
}

/** One synthetic delegate row, with a planted label and the real column set. */
function syntheticRow(index, rand, { sentinel, label }) {
  const reportChars = Math.max(0, Math.round(200 + 150 * gaussian(rand)));
  const citationRows = Math.max(0, Math.round(3 + 2 * gaussian(rand)));
  const touchedPaths = Math.max(0, Math.round(5 + 3 * gaussian(rand)));
  const generation = 1 + Math.min(2, Math.max(0, Math.round(gaussian(rand) + 0.5)));
  const planted = [Math.log1p(reportChars), citationRows, touchedPaths, generation];
  const probability = 1 / (1 + Math.exp(-plantedScore(planted)));
  const plantedLabel = label === undefined ? (rand() < probability ? 1 : 0) : label;
  // Recent timestamps (the CLI windows on created_at) in the brain's own TEXT format, in
  // index order, so time-split index arithmetic equals the SQL order.
  const createdAt = new Date(Date.now() - (CLOCK_SPAN_MINUTES - index) * 60000).toISOString()
    .replace('T', ' ').replace(/\.\d+Z$/, '');
  const facts = {
    terminal_status: plantedLabel === 1 ? 'report_ready' : 'failed',
    failure_class: plantedLabel === 1 ? null : 'stopped',
    generation,
    report_source: 'report',
    report_citation_rows: citationRows,
    report_chars: reportChars,
    worker_spend_usd: 0.001 * (index + 1),
    harness: 'codex-cli',
    route: 'route-x',
    model: 'model-x',
    worker_profile: 'implementation',
    task: { class: CLASSES[index % 3], size: 'M', risk: 'low', files_n: 3 },
    touched_paths_n: touchedPaths,
    lead_edits_overlap_n: 0,
    landing: null,
    exit_code: 0,
    tool_counts: { Read: 3, Edit: 1, Bash: 2 },
    brief_chars: 900,
  };
  if (sentinel) facts.sentinel = SENTINEL;
  return {
    id: sentinel ? `${SENTINEL}-${index}` : `row-${String(index).padStart(4, '0')}`,
    seq: index + 1,
    kind: 'delegate',
    label: plantedLabel === 1 ? 'accepted' : 'failed',
    landed: 0,
    grade_json: JSON.stringify({ sufficient: plantedLabel === 1 }),
    facts_json: JSON.stringify(facts),
    verdict_json: JSON.stringify({ verdict: 'pass', confidence: 0.8, version: 1, checks: { terminal_ok: true, not_failed: true } }),
    created_at: createdAt,
    task_class: CLASSES[index % 3],
    task_size: 'M',
    task_risk: 'low',
    worker_profile: 'implementation',
    generation,
    report_chars: reportChars,
    report_citation_rows: citationRows,
    touched_paths_n: touchedPaths,
    worker_spend_usd: 0.001 * (index + 1),
    planted,
  };
}

function syntheticRows(count, { seed = 1234, sentinelFrom = Infinity, label } = {}) {
  const rand = metrics.mulberry32(seed);
  const rows = [];
  for (let index = 0; index < count; index++) {
    rows.push(syntheticRow(index, rand, { sentinel: index >= sentinelFrom, label }));
  }
  return rows;
}

/** Write a brain file with exactly the columns the bake-off reads. */
function writeBrain(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE helper_outcomes (
    id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, label TEXT, landed INTEGER, grade_json TEXT,
    facts_json TEXT, verdict_json TEXT, created_at TEXT,
    task_class TEXT, task_size TEXT, task_risk TEXT, worker_profile TEXT,
    generation INTEGER, report_chars INTEGER, report_citation_rows INTEGER,
    touched_paths_n INTEGER, worker_spend_usd REAL)`);
  const insert = db.prepare(`INSERT INTO helper_outcomes
    (id, seq, kind, label, landed, grade_json, facts_json, verdict_json, created_at,
     task_class, task_size, task_risk, worker_profile, generation, report_chars,
     report_citation_rows, touched_paths_n, worker_spend_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(row.id, row.seq, row.kind, row.label, row.landed, row.grade_json, row.facts_json,
      row.verdict_json, row.created_at, row.task_class, row.task_size, row.task_risk,
      row.worker_profile, row.generation, row.report_chars, row.report_citation_rows,
      row.touched_paths_n, row.worker_spend_usd);
  }
  db.close();
}

/** The planted model's own AUC on the CLI's TEST split (time order, 60/20/20). */
function plantedTestAuc(rows) {
  const nTrain = Math.max(1, Math.floor(rows.length * 0.6));
  const nVal = Math.max(1, Math.floor(rows.length * 0.2));
  const test = rows.slice(nTrain + nVal);
  const scores = [];
  const labels = [];
  for (const row of test) {
    scores.push(1 / (1 + Math.exp(-plantedScore(row.planted))));
    labels.push(row.label === 'accepted' ? 1 : 0);
  }
  return { auc: metrics.auc(scores, labels), labels };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listFiles(root, prefix = '') {
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(root, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

function runCli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    json: result.stdout && result.stdout.trim().startsWith('{') ? JSON.parse(result.stdout) : null,
  };
}

/** The writer stub: zero weights in round 0, prose in the malformed round, the planted
 * coefficients (mapped into W1/W2 on the STANDARDISED columns) everywhere else. */
function writeStub(dir, config) {
  const stubPath = path.join(dir, 'stub-writer.js');
  const configPath = path.join(dir, 'stub-config.json');
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  fs.writeFileSync(stubPath, `'use strict';
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const match = /^## Round (\\d+)/m.exec(input);
  const round = match ? Number(match[1]) : -1;
  if (round === config.malformedRound) {
    process.stdout.write('I would rather describe a training procedure than write weights.');
    return;
  }
  if (round === 0) {
    process.stdout.write(JSON.stringify(config.zero));
    return;
  }
  process.stdout.write(JSON.stringify(config.planted));
});
`);
  return `cmd:"${process.execPath}" "${stubPath}" "${configPath}"`;
}

/** W1 row 0 carries the planted coefficients; W2 reads that single unit out monotonically. */
function plantedWeights(names) {
  const hidden = 16;
  const W1 = Array.from({ length: hidden }, () => new Array(names.length).fill(0));
  const plantedColumns = [
    ['report_chars', COEFFICIENTS[0]],
    ['report_citation_rows', COEFFICIENTS[1]],
    ['touched_paths_n', COEFFICIENTS[2]],
    ['generation', COEFFICIENTS[3]],
  ];
  for (const [name, coefficient] of plantedColumns) {
    const index = names.indexOf(name);
    assert.ok(index >= 0, `feature ${name} must exist (leakage rule?)`);
    W1[0][index] = coefficient;
  }
  const W2 = new Array(hidden).fill(0);
  W2[0] = 2;
  return { W1, b1: new Array(hidden).fill(0), W2, b2: 0 };
}

function zeroWeights(names) {
  return { W1: Array.from({ length: 16 }, () => new Array(names.length).fill(0)), b1: new Array(16).fill(0), W2: new Array(16).fill(0), b2: 0 };
}

const main = {};

before(() => {
  main.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bakeoff-main-'));
  main.brainDir = path.join(main.dir, 'brain');
  main.brain = path.join(main.brainDir, 'helper.db');
  main.stateDir = path.join(main.dir, 'state');
  fs.mkdirSync(main.stateDir, { recursive: true });
  main.rows = syntheticRows(ROWS, { sentinelFrom: Math.floor(ROWS * 0.6) });
  writeBrain(main.brain, main.rows);
  main.brainSha = sha256File(main.brain);
  main.brainMtime = fs.statSync(main.brain).mtimeMs;
  main.brainDirBefore = fs.readdirSync(main.brainDir);

  const names = features.featureNames('label');
  main.planted = plantedTestAuc(main.rows);
  const writer = writeStub(main.dir, {
    malformedRound: MALFORMED_ROUND,
    zero: zeroWeights(names),
    planted: plantedWeights(names),
  });
  main.run = runCli([
    '--brain', main.brain, '--target', 'label', '--arms', 'A,B,C,D', '--since-days', '3650',
    '--writer', writer, '--forward-passes', String(FORWARD_PASSES), '--seed', '11', '--json',
  ], { XDG_STATE_HOME: main.stateDir });
  main.stateFiles = listFiles(main.stateDir);
  main.brainShaAfter = sha256File(main.brain);
  main.brainMtimeAfter = fs.statSync(main.brain).mtimeMs;
  main.brainDirAfter = fs.readdirSync(main.brainDir);
});

after(() => {
  fs.rmSync(main.dir, { recursive: true, force: true });
});

test('the run succeeds and every requested arm reports a TEST score', () => {
  assert.equal(main.run.status, 0, main.run.stderr);
  const output = main.run.json;
  assert.ok(output, `stdout was not JSON: ${main.run.stdout}`);
  assert.equal(output.gate, 'open');
  assert.equal(output.underpowered, false);
  assert.deepEqual(output.split, { train: 600, val: 200, test: 200 });
  assert.equal(output.eligible.rows, ROWS);
  for (const arm of ['A', 'B', 'C', 'D']) {
    assert.ok(output.arms[arm], `arm ${arm} missing`);
    assert.equal(typeof output.arms[arm].auc, 'number', `arm ${arm} AUC`);
  }
});

test('B and D land within +-0.03 of the planted model on TEST, and A is below B', () => {
  const output = main.run.json;
  const planted = main.planted.auc;
  assert.ok(planted > 0.7, `planted AUC should be strong, got ${planted}`);
  assert.ok(Math.abs(output.arms.B.auc - planted) <= 0.03, `B ${output.arms.B.auc} vs planted ${planted}`);
  assert.ok(Math.abs(output.arms.D.auc - planted) <= 0.03, `D ${output.arms.D.auc} vs planted ${planted}`);
  assert.ok(output.arms.A.auc < output.arms.B.auc, `A ${output.arms.A.auc} must be below B ${output.arms.B.auc}`);
  assert.ok(output.arms.C.auc > output.arms.A.auc, `C ${output.arms.C.auc} must beat the base-rate floor`);
});

test('arm C picks a later round, prints its sha, and counts the malformed reply', () => {
  const armC = main.run.json.arms.C;
  assert.equal(armC.forward_passes, FORWARD_PASSES);
  assert.ok(armC.best_round > 0, `best_round must be a later round, got ${armC.best_round}`);
  assert.notEqual(armC.best_round, MALFORMED_ROUND);
  assert.match(armC.weights_sha256, /^[0-9a-f]{64}$/);
  assert.equal(armC.rounds_failed, 1);
  assert.equal(/bakeoff failed/.test(main.run.stderr), false, main.run.stderr);
});

test('no saved prompt carries a validation or test row', () => {
  const runDir = path.join(main.stateDir, 'ctm-memda', 'bakeoff', main.run.json.runId);
  const promptFiles = fs.readdirSync(runDir).filter((name) => name.endsWith('.prompt.txt')).sort();
  assert.equal(promptFiles.length, FORWARD_PASSES + 1);
  const names = features.featureNames('label');
  for (const file of promptFiles) {
    const prompt = fs.readFileSync(path.join(runDir, file), 'utf8');
    assert.equal(prompt.includes(SENTINEL), false, `${file} leaked a validation/test row`);
    const csvStart = prompt.indexOf('```', prompt.indexOf('## Training split')) + 3;
    const csv = prompt.slice(csvStart, prompt.indexOf('```', csvStart)).trim();
    const lines = csv.split('\n');
    assert.equal(lines[0], `${names.join(',')},y`);
    assert.equal(lines.length - 1, main.run.json.split.train, `${file} CSV rows`);
  }
});

test('the run directory holds every round plus audit.json', () => {
  const runDir = path.join(main.stateDir, 'ctm-memda', 'bakeoff', main.run.json.runId);
  for (let round = 0; round <= FORWARD_PASSES; round++) {
    const tag = `round-${String(round).padStart(2, '0')}`;
    for (const suffix of ['prompt.txt', 'reply.txt', 'json']) {
      assert.ok(fs.existsSync(path.join(runDir, `${tag}.${suffix}`)), `${tag}.${suffix} missing`);
    }
  }
  // The malformed round is RECORDED as a failed round, with its prose reply kept verbatim.
  const malformed = JSON.parse(fs.readFileSync(path.join(runDir, `round-0${MALFORMED_ROUND}.json`), 'utf8'));
  assert.equal(malformed.ok, false);
  assert.match(malformed.error, /reply is not JSON/);
  assert.equal(malformed.weights_sha256, null);
  assert.match(fs.readFileSync(path.join(runDir, `round-0${MALFORMED_ROUND}.reply.txt`), 'utf8'), /rather describe a training procedure/);
  const audit = JSON.parse(fs.readFileSync(path.join(runDir, 'audit.json'), 'utf8'));
  assert.ok(Object.prototype.hasOwnProperty.call(audit, 'tool_free'));
  assert.equal(typeof audit.tool_free_reason, 'string');
  assert.equal(audit.rounds_failed, 1);
  assert.equal(audit.best_round, main.run.json.arms.C.best_round);
  assert.equal(audit.weights_sha256, main.run.json.arms.C.weights_sha256);
  assert.equal(audit.rounds_total, FORWARD_PASSES + 1);
  assert.equal(audit.rounds.length, FORWARD_PASSES + 1);
  assert.equal(audit.env_state_dir, runDir, 'the writer sandbox state must live inside the run directory');
  const writer = JSON.parse(fs.readFileSync(path.join(runDir, 'writer.json'), 'utf8'));
  assert.equal(writer.kind, 'cmd');
  assert.equal(writer.cwd, runDir);
});

test('the brain is untouched and every new file lives under the run directory', () => {
  assert.equal(bakeoff.OPEN_OPTIONS.readOnly, true, 'the CLI must open the brain read-only (mode=ro)');
  assert.equal(main.brainShaAfter, main.brainSha, 'brain bytes changed');
  assert.equal(main.brainMtimeAfter, main.brainMtime, 'brain mtime changed');
  assert.deepEqual(main.brainDirAfter, main.brainDirBefore, 'a file appeared beside the brain');
  assert.ok(main.stateFiles.length > 0);
  const runRoot = path.join('ctm-memda', 'bakeoff');
  for (const file of main.stateFiles) {
    assert.ok(file.startsWith(`${runRoot}/`), `${file} was written outside the run directory`);
  }
});

test('--force below the gate reports underpowered with a CI per arm', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bakeoff-force-'));
  try {
    const brain = path.join(dir, 'brain', 'helper.db');
    const rows = syntheticRows(40, { seed: 77 });
    writeBrain(brain, rows);
    const run = runCli([
      '--brain', brain, '--target', 'label', '--force', '--arms', 'A,B,D', '--since-days', '3650',
      '--seed', '5', '--json',
    ], { XDG_STATE_HOME: path.join(dir, 'state') });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.json.gate, 'closed');
    assert.equal(run.json.underpowered, true);
    assert.equal(run.json.eligible.rows, 40);
    assert.equal(run.json.need.rows, 300);
    for (const arm of ['A', 'B', 'D']) {
      assert.ok(run.json.arms[arm].ci, `arm ${arm} has no CI`);
      assert.ok(run.json.arms[arm].ci.auc, `arm ${arm} has no AUC CI`);
      assert.ok(run.json.arms[arm].ci.auc.lo <= run.json.arms[arm].ci.auc.hi);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a single-class brain reports AUC undefined and fits nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bakeoff-oneclass-'));
  try {
    const brain = path.join(dir, 'brain', 'helper.db');
    writeBrain(brain, syntheticRows(40, { seed: 91, label: 0 }));
    const run = runCli(['--brain', brain, '--target', 'label', '--force', '--since-days', '3650', '--json'], { XDG_STATE_HOME: path.join(dir, 'state') });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.json.underpowered, true);
    assert.deepEqual(run.json.eligible, { rows: 40, pos: 0, neg: 40 });
    assert.match(run.json.reason, /AUC is undefined/);
    assert.equal(run.json.arms, undefined);
    assert.equal(fs.existsSync(path.join(dir, 'state')), false, 'nothing may be written when nothing is fitted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the label target excludes every deterministic input of its label', () => {
  const labelNames = features.featureNames('label');
  for (const excluded of features.LEAKY_FOR_LABEL) {
    assert.equal(labelNames.includes(excluded), false, `${excluded} must be excluded for --target label`);
  }
  const schemaNames = features.FEATURE_SCHEMA.map((entry) => entry.name);
  assert.deepEqual(labelNames, schemaNames.filter((name) => !features.LEAKY_FOR_LABEL.includes(name)));
  const gradeNames = features.featureNames('grade');
  for (const name of ['lead_edits_overlap_n', 'landing', 'failure_class', 'terminal_status', 'verdict_terminal_ok', 'verdict_not_failed', 'verdict_not_redone']) {
    assert.ok(gradeNames.includes(name), `${name} must stay for --target grade`);
  }
  for (const entry of features.FEATURE_SCHEMA) {
    assert.equal(typeof entry.meaning, 'string');
    assert.equal(typeof entry.transform, 'string');
  }
});

test('--target grade reads grade_json.sufficient booleans', () => {
  assert.equal(features.targetOf({ grade_json: JSON.stringify({ sufficient: true }) }, 'grade'), 1);
  assert.equal(features.targetOf({ grade_json: JSON.stringify({ sufficient: false }) }, 'grade'), 0);
  assert.equal(features.targetOf({ grade_json: JSON.stringify({ ok: true }) }, 'grade'), null);
  assert.equal(features.targetOf({ grade_json: 'not json' }, 'grade'), null);
  assert.equal(features.targetOf({}, 'grade'), null);
  assert.equal(features.targetOf({ label: 'accepted' }, 'label'), 1);
  assert.equal(features.targetOf({ label: 'reworked' }, 'label'), 0);
  assert.equal(features.targetOf({ label: 'unmeasured' }, 'label'), null);
  assert.equal(features.targetOf({ label: null, landed: 1 }, 'label'), 1);
});

test('the CLI exits 2 on usage errors and never runs arm C without an explicit writer', () => {
  const missing = runCli(['--brain', path.join(os.tmpdir(), 'bakeoff-no-such-brain.db'), '--json'], {});
  assert.equal(missing.status, 2, missing.stderr);
  const noWriter = runCli(['--brain', main.brain, '--arms', 'A,C', '--json'], { XDG_STATE_HOME: main.stateDir });
  assert.equal(noWriter.status, 2, noWriter.stderr);
  assert.match(noWriter.stderr, /refusing to run arm C without an explicit --writer/);
  assert.match(noWriter.stderr, /codex-exec:gpt-6-astra/);
  const unknown = runCli(['--brain', main.brain, '--nope'], {});
  assert.equal(unknown.status, 2, unknown.stderr);
});
