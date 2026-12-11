'use strict';

// @test-inputs: ../bin/routing-evidence.js ../bin/lib/routing-evidence/verbs.js ../bin/lib/routing-evidence/config.js

// The read-only `rules` / `report` / `plan` verbs, the `<dataDir>/routing-evidence.config.json`
// reader, and the shipped user guide's own example study.
//
// Tier: unit. Real temp-dir sqlite files (never the data dir), the verb bodies called directly with
// injected streams, and two smoke tests driving the CLI's exported `main` in-process (no child
// process, no port — the same shape tests/routing-evidence-store.test.js uses). Every handle this file
// opens is closed in `after`; every temp dir is removed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { projectDirs, REPO_ROOT } = require('../../../tools/lib-repo-layout');
const { projectBinDir } = require('@memda/shared/repo-root');
const routingEvidence = require('../bin/routing-evidence');
const store = require('../bin/lib/routing-evidence/store');
const { parseStudyDir } = require('../bin/lib/routing-evidence/study-format');
const verbs = require('../bin/lib/routing-evidence/verbs');

const DIRS = projectDirs();
/** The project's own script directory, probed rather than spelled (tools/layout-literal-lint.js). */
const BIN_DIR = projectBinDir(path.join(REPO_ROOT, DIRS.ctm));
const CLI = path.join(BIN_DIR, 'routing-evidence.js');
const FIXTURE_ROOT = path.join(REPO_ROOT, DIRS.ctm, 'tests', 'fixtures', 'routing-evidence', 'v54-qr5');
const EXAMPLE_DIR = path.join(REPO_ROOT, DIRS.ctm, 'docs', 'guides', 'measured-routing-example');

/** The screen's three excluded items. */
const EXCLUDED_ITEMS = ['pk-1d35', 'pk-9fc5', 'pk-b2cd'];
/** The reviewer candidate set, incumbent first. */
const CANDIDATES = ['claude-opus-5-5', 'deepseek-v4p1-flash', 'glm-5.2', 'kimi-k3.1-pro'];
/** the bare-rate refusal, verbatim. */
const NO_CONTROLS = 'study has no control items: a reviewer study needs passing patches to measure false alarms';

const TEMP_ROOTS = [];
const OPEN_DBS = [];

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `routing-evidence-cli-${label}-`));
  TEMP_ROOTS.push(dir);
  return dir;
}

function open(dbPath) {
  const db = store.openStore(dbPath);
  OPEN_DBS.push(db);
  return db;
}

/** A collector for the verbs' injected `out`/`err` streams. */
function sink() {
  const chunks = [];
  return { write: (text) => { chunks.push(text); }, text: () => chunks.join('') };
}

/** Call one verb body directly (they are synchronous and return the exit code). */
function runVerb(name, parsed) {
  const out = sink();
  const err = sink();
  const code = verbs[name](parsed, out, err);
  return { code, out: out.text(), err: err.text() };
}

/** Drive the CLI's own exported entry in-process (argument grammar + dispatch + exit-code mapping). */
async function runCli(argv) {
  const out = sink();
  const err = sink();
  const code = await routingEvidence.main(argv, { out, err });
  return { code, out: out.text(), err: err.text() };
}

/** Import one checked-in fixture study into a fresh temp db; returns the db path. */
function importFixture(...names) {
  return importFixtureInto(tempDir('fixture'), ...names);
}

/** Import the fixture studies into a caller-chosen dir (so a config file can sit beside the db). */
function importFixtureInto(root, ...names) {
  const dbPath = path.join(root, 'core.db');
  const db = open(dbPath);
  for (const name of names) store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, name)));
  db.close();
  return dbPath;
}

/** Write a minimal study directory (all rows agree with their truth). */
function writeStudyDir(dir, { items, models, role = 'reviewer', name = 'minimal-study' }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'study.json'), `${JSON.stringify({
    format: 'routing-study/1',
    name,
    revision: 1,
    role,
    condition: { tools: 'probe' },
    incumbent: { model: models[0], route: '' },
    stage: 'imported',
    graders: [{ id: 'g1', blind: true }],
    rubric_sha256: null,
  }, null, 2)}\n`);
  const lines = [];
  for (const item of items) {
    for (const model of models) {
      const correct = item.truth === 'control';
      const row = {
        item: item.id,
        truth: item.truth,
        job: 'bugfix/judgement/ordinary',
        model,
        route: '',
        harness: '',
        effort: '',
        findings: [{ grade: 'right', evidence_kind: null }],
        cost_usd: 0.03,
        cost_source: 'study_file',
      };
      if (role === 'reviewer') row.verdict = correct ? 'approve' : 'request_changes';
      else row.resolved = correct;
      lines.push(JSON.stringify(row));
    }
  }
  fs.writeFileSync(path.join(dir, 'rows.jsonl'), `${lines.join('\n')}\n`);
  return dir;
}

function pNonInferior(ruleJson, model) {
  const group = ruleJson.find((entry) => entry.condition_key === 'tools=probe') || ruleJson[0];
  const cand = group.candidates.find((entry) => entry.model === model && !entry.derived);
  return cand.primary.pNonInferior;
}

test.after(() => {
  for (const db of OPEN_DBS) { try { db.close(); } catch { /* expected: already closed */ } }
  for (const dir of TEMP_ROOTS) fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * `rules` on an empty install, and the fixture's two groups
 * ------------------------------------------------------------------ */

test('rules on a db with no routing tables prints "no studies recorded" and exits 0', () => {
  const dbPath = path.join(tempDir('rules-empty'), 'core.db');
  const result = runVerb('runRules', { db: dbPath });
  assert.equal(result.code, 0);
  assert.equal(result.out, `${verbs.NO_STUDIES}\n`);
  assert.equal(result.err, '');
});

test('rules on a db whose tables exist but hold no studies still prints "no studies recorded"', () => {
  const dbPath = path.join(tempDir('rules-tables'), 'core.db');
  open(dbPath).close(); // a writable open creates the routing tables
  const result = runVerb('runRules', { db: dbPath });
  assert.equal(result.code, 0);
  assert.equal(result.out.trim(), verbs.NO_STUDIES);
});

test('rules on the fixture prints exactly two lines, one per condition, both insufficient', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = runVerb('runRules', { db: dbPath });
  assert.equal(result.code, 0, result.err);
  const lines = result.out.trim().split('\n');
  assert.equal(lines.length, 2, `expected two groups, got:\n${result.out}`);
  for (const line of lines) assert.match(line, /^insufficient {2}reviewer {2}bugfix\/judgement\/ordinary {2}tools=(none|probe) {2}/);
  assert.ok(lines.some((line) => line.includes('tools=none')));
  assert.ok(lines.some((line) => line.includes('tools=probe')));
});

test('rules --json is an array of the two groups with their keys', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = runVerb('runRules', { db: dbPath, json: true });
  assert.equal(result.code, 0, result.err);
  const parsed = JSON.parse(result.out);
  assert.equal(parsed.length, 2);
  const keys = parsed.map((group) => group.key).sort();
  assert.deepEqual(keys, [
    'routing/measured/reviewer/bugfix/judgement/ordinary/tools=none',
    'routing/measured/reviewer/bugfix/judgement/ordinary/tools=probe',
  ]);
  for (const group of parsed) assert.equal(group.state, 'insufficient');
});

/* ------------------------------------------------------------------ *
 * The reviewer report reproduces those tables
 * ------------------------------------------------------------------ */

test('report --role reviewer --condition tools=probe carries the evidence', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = runVerb('runReport', { role: 'reviewer', condition: 'tools=probe', db: dbPath });
  assert.equal(result.code, 0, result.err);
  const text = result.out;
  assert.match(text, /^state: insufficient$/m);
  for (const item of EXCLUDED_ITEMS) assert.ok(text.includes(item), `the report names excluded item ${item}`);
  assert.match(text, /excluded items:/);
  // The four reviewer candidates and their correct counts (incumbent 7/7, the rest 6/7).
  assert.match(text, /claude-opus-5-5\s+7\/7\s/);
  for (const model of CANDIDATES.slice(1)) {
    assert.ok(new RegExp(`${model.replace('.', '\\.')}\\s+6/7\\s`).test(text), `report shows ${model} at 6/7`);
  }
  assert.match(text, /0\.59/, 'the report prints P(NI) 0.59');
  assert.match(text, /launch_shape_missing/, 'derived rows are marked launch_shape_missing');
  assert.match(text, /\(derived\)/, 'derived rows are marked derived');
  assert.match(text, /cost-vs-quality frontier/);
});

test('report --json exposes the same group as structured data', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = runVerb('runReport', { role: 'reviewer', condition: 'tools=probe', db: dbPath, json: true });
  assert.equal(result.code, 0, result.err);
  const groups = JSON.parse(result.out);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].state, 'insufficient');
  assert.deepEqual(groups[0].excluded.map((entry) => entry.item_id).sort(), [...EXCLUDED_ITEMS].sort());
  const incumbent = groups[0].candidates.find((cand) => cand.model === 'claude-opus-5-5' && !cand.derived);
  assert.equal(incumbent.primary.k, 7);
  assert.equal(incumbent.primary.n, 7);
});

/* ------------------------------------------------------------------ *
 * `plan` prices the study offline
 * ------------------------------------------------------------------ */

test('plan prices four candidates at stage1 14 and total ≈ 32.2', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = runVerb('runPlan', {
    role: 'reviewer',
    job: 'bugfix/judgement/ordinary',
    condition: 'tools=probe',
    candidates: CANDIDATES.join(','),
    db: dbPath,
  });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^stage 1: 14 items$/m);
  const total = Number(/^\s+total\s+([\d.]+)$/m.exec(result.out)[1]);
  assert.ok(Math.abs(total - 32.2) <= 0.05, `total ${total} is not ≈ 32.2`);
  assert.match(result.out, /controls required: at least 10 control item\(s\)/);
});

test('dropping the most expensive candidate prices the rest at ≈ 11.2', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = runVerb('runPlan', {
    role: 'reviewer',
    job: 'bugfix/judgement/ordinary',
    condition: 'tools=probe',
    candidates: CANDIDATES.slice(0, 3).join(','),
    db: dbPath,
  });
  assert.equal(result.code, 0, result.err);
  const total = Number(/^\s+total\s+([\d.]+)$/m.exec(result.out)[1]);
  assert.ok(Math.abs(total - 11.2) <= 0.05, `total ${total} is not ≈ 11.2`);
});

test('--json plan is structured and the CLI source opens no network module', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = runVerb('runPlan', {
    role: 'reviewer',
    job: 'bugfix/judgement/ordinary',
    condition: 'tools=probe',
    candidates: CANDIDATES.join(','),
    db: dbPath,
    json: true,
  });
  assert.equal(result.code, 0, result.err);
  const plan = JSON.parse(result.out);
  assert.equal(plan.stage1, 14);
  assert.equal(plan.items, 89);
  assert.equal(typeof plan.costUsd.total, 'number');

  // Zero network: no shipped module in the CLI's own tree requires http/https, and a throwing
  // global fetch changes nothing.
  const requireHttp = /require\(\s*['"](?:node:)?https?['"]\s*\)/;
  for (const file of [CLI, path.join(BIN_DIR, 'lib', 'routing-evidence', 'verbs.js'), path.join(BIN_DIR, 'lib', 'routing-evidence', 'config.js')]) {
    assert.equal(requireHttp.test(fs.readFileSync(file, 'utf8')), false, `${path.basename(file)} requires http/https`);
  }
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network is not available'); };
  try {
    const offline = runVerb('runPlan', {
      role: 'reviewer',
      job: 'bugfix/judgement/ordinary',
      condition: 'tools=probe',
      candidates: CANDIDATES.join(','),
      db: dbPath,
    });
    assert.equal(offline.code, 0, offline.err);
    assert.match(offline.out, /^items needed: 89/m);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------------------------------------------ *
 * the lead role — computeRule's cell branch carries no job of its own
 * ------------------------------------------------------------------ */

test('lead: report --role lead names the group job and condition (never "undefined")', () => {
  const dir = writeStudyDir(path.join(tempDir('lead'), 'study'), {
    role: 'lead',
    items: [{ id: 't-1', truth: 'control' }, { id: 't-2', truth: 'defect' }],
    models: ['model-x', 'model-y'],
  });
  const dbPath = path.join(tempDir('lead-db'), 'core.db');
  const db = open(dbPath);
  const parsed = parseStudyDir(dir);
  assert.equal(parsed.refusals.length, 0, JSON.stringify(parsed.refusals));
  store.importStudy(db, parsed);
  db.close();

  const report = runVerb('runReport', { role: 'lead', db: dbPath });
  assert.equal(report.code, 0, report.err);
  assert.match(report.out, /^group: lead {2}bugfix\/judgement\/ordinary {2}tools=probe$/m);
  assert.match(report.out, /^key: {3}routing\/measured\/lead\/bugfix\/judgement\/ordinary\/tools=probe$/m);
  assert.doesNotMatch(report.out, /undefined/);

  const rules = runVerb('runRules', { role: 'lead', db: dbPath });
  assert.equal(rules.code, 0, rules.err);
  assert.match(rules.out, /^insufficient {2}lead {2}bugfix\/judgement\/ordinary {2}tools=probe {2}/);
});

/* ------------------------------------------------------------------ *
 * a reviewer study with no control items is refused
 * ------------------------------------------------------------------ */

test('report on a 0-control reviewer study exits 2 with the refusal message', () => {
  const dir = writeStudyDir(path.join(tempDir('no-controls'), 'study'), {
    items: [{ id: 'pkt-1', truth: 'defect' }, { id: 'pkt-2', truth: 'defect' }],
    models: ['model-a'],
  });
  const dbPath = path.join(tempDir('no-controls-db'), 'core.db');
  const db = open(dbPath);
  const parsed = parseStudyDir(dir);
  assert.equal(parsed.refusals.length, 0, 'the 0-control study is otherwise valid');
  store.importStudy(db, parsed);
  db.close();

  const report = runVerb('runReport', { role: 'reviewer', db: dbPath });
  assert.equal(report.code, 2);
  assert.ok(report.err.includes(NO_CONTROLS), report.err);
  assert.equal(verbs.NO_CONTROLS_MESSAGE, NO_CONTROLS);

  const plan = runVerb('runPlan', { role: 'reviewer', job: 'bugfix/judgement/ordinary', condition: 'tools=probe', candidates: 'model-a', db: dbPath });
  assert.equal(plan.code, 2);
  assert.ok(plan.err.includes(NO_CONTROLS), plan.err);
});

/* ------------------------------------------------------------------ *
 * the config reader moves a margin and warns on a bad file
 * ------------------------------------------------------------------ */

test('a config margin of 0.20 changes P(NI); an invalid config warns and falls back', () => {
  const root = tempDir('config');
  const dbPath = importFixtureInto(root, 'tools-none', 'tools-probe');

  const base = runVerb('runReport', { role: 'reviewer', condition: 'tools=probe', db: dbPath, json: true });
  assert.equal(base.code, 0, base.err);
  const defaultP = pNonInferior(JSON.parse(base.out), 'deepseek-v4p1-flash');
  assert.ok(Math.abs(defaultP - 0.59) < 0.02, `default P(NI) ${defaultP} is not ≈ 0.59`);

  fs.writeFileSync(path.join(root, 'routing-evidence.config.json'), `${JSON.stringify({ roles: { reviewer: { margin: 0.20 } } })}\n`);
  const widened = runVerb('runReport', { role: 'reviewer', condition: 'tools=probe', db: dbPath, json: true });
  assert.equal(widened.code, 0, widened.err);
  const widenedP = pNonInferior(JSON.parse(widened.out), 'deepseek-v4p1-flash');
  assert.ok(widenedP > defaultP, `P(NI) should rise with a wider margin (${widenedP} vs ${defaultP})`);

  fs.writeFileSync(path.join(root, 'routing-evidence.config.json'), `${JSON.stringify({ roles: { reviewer: { margin: 9 } } })}\n`);
  const invalid = runVerb('runReport', { role: 'reviewer', condition: 'tools=probe', db: dbPath, json: true });
  assert.equal(invalid.code, 0);
  assert.match(invalid.err, /warning: routing-evidence\.config\.json: roles\.reviewer\.margin must be a number in \(0, 0\.5\]/);
  const fallbackP = pNonInferior(JSON.parse(invalid.out), 'deepseek-v4p1-flash');
  assert.equal(fallbackP, defaultP, 'an invalid margin falls back to the code default');
});

test('--margin on the CLI overrides the configured margin', () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const configured = runVerb('runReport', { role: 'reviewer', condition: 'tools=probe', db: dbPath, json: true });
  const narrow = runVerb('runReport', { role: 'reviewer', condition: 'tools=probe', margin: '0.30', db: dbPath, json: true });
  assert.equal(narrow.code, 0, narrow.err);
  assert.ok(
    pNonInferior(JSON.parse(narrow.out), 'glm-5.2') > pNonInferior(JSON.parse(configured.out), 'glm-5.2'),
    '--margin 0.30 widens the interval and raises P(NI)',
  );
});

/* ------------------------------------------------------------------ *
 * the shipped guide's example study imports cleanly
 * ------------------------------------------------------------------ */

// The example ships beside the user guide in this tree; a tree that does not carry the guide (the oss
// export routes this docs dir elsewhere) has nothing to import, so the case skips there instead of
// reading a path that is absent by design.
test('the guide example dir parses and imports with 0 refusals', { skip: !fs.existsSync(EXAMPLE_DIR) && 'the guide example dir is not in this tree' }, () => {
  const parsed = parseStudyDir(EXAMPLE_DIR);
  assert.equal(parsed.refusals.length, 0, `example refusals: ${JSON.stringify(parsed.refusals)}`);
  assert.ok(parsed.study, 'the example study parses');
  assert.equal(parsed.study.role, 'reviewer');

  const dbPath = path.join(tempDir('example'), 'core.db');
  const db = open(dbPath);
  const result = store.importStudy(db, parsed);
  db.close();
  assert.equal(result.added, parsed.rows.length);
  assert.ok(result.added >= 4, 'the example carries at least four rows');

  const rules = runVerb('runRules', { db: dbPath });
  assert.equal(rules.code, 0, rules.err);
  assert.equal(rules.out.trim().split('\n').length, 1, rules.out);
});

/* ------------------------------------------------------------------ *
 * smoke — the CLI's own entry (`main`), driven in-process
 * ------------------------------------------------------------------ */

test('smoke: the CLI entry prints "no studies recorded" on a fresh db', async () => {
  const dbPath = path.join(tempDir('empty-db'), 'core.db');
  const result = await runCli(['rules', '--db', dbPath]);
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out.trim(), 'no studies recorded');
  assert.equal(result.err, '');
});

test('smoke: report --role reviewer --condition tools=probe exits 0 and prints the state', async () => {
  const dbPath = importFixture('tools-none', 'tools-probe');
  const result = await runCli(['report', '--role', 'reviewer', '--condition', 'tools=probe', '--db', dbPath]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^state: insufficient$/m);
  assert.match(result.out, /launch_shape_missing/);
});

/* ------------------------------------------------------------------ *
 * failure paths of the added calls
 * ------------------------------------------------------------------ */

test('usage: report without --role, and plan without its required arguments, exit 64', async () => {
  const noRole = await runCli(['report']);
  assert.equal(noRole.code, 64);
  assert.match(noRole.err, /--role is required/);
  const noCandidates = await runCli(['plan', '--role', 'reviewer', '--job', 'bugfix/judgement/ordinary', '--condition', 'tools=probe']);
  assert.equal(noCandidates.code, 64);
  assert.match(noCandidates.err, /--candidates is required/);
  const badMargin = await runCli(['report', '--role', 'reviewer', '--margin', '2']);
  assert.equal(badMargin.code, 64);
  assert.match(badMargin.err, /--margin must be a number in \(0, 0\.5\]/);
});
