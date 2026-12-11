'use strict';

// @test-inputs: ../bin/routing-evidence.js ../bin/lib/routing-evidence/study-format.js ../bin/lib/routing-evidence/store.js ../bin/lib/routing-evidence/verbs.js ../bin/lib/routing-evidence/adapter-fair-compare.js ../bin/lib/fair-compare/blind.js ../lib/migrations/v93-routing-measurements.js ../lib/lane-policy/lead-policy.js ../../shared/routing-stats.js ../../shared/routing-rule-compute.js

// The measurement store and the generic study importer.
//
// Tier: unit. Real temp-dir sqlite files (never the data dir), the CLI driven through its own `main`
// with injected streams (no child process, no port), and the checked-in fixture read as-is. Every handle
// this file opens is closed in `after`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { parseStudyDir, parseSecondGrades, canonicalConditionKey, isValidJob, TASK_CLASSES, UUID_RE, MAX_REFUSALS } = require('../bin/lib/routing-evidence/study-format');
const store = require('../bin/lib/routing-evidence/store');
const { parseFairCompareRun, hiddenRootFor, usdOf } = require('../bin/lib/routing-evidence/adapter-fair-compare');
const { blindIdFor, sealMap } = require('../bin/lib/fair-compare/blind');
const { projectBinDir } = require('@memda/shared/repo-root');
const routingEvidence = require('../bin/routing-evidence');
const v93 = require('../lib/migrations/v93-routing-measurements');

const FIXTURE_ROOT = path.join(__dirname, 'fixtures/routing-evidence/v54-qr5');
/** The three items the screen excludes, in both conditions. */
const SUSPECT_ITEMS = ['pk-1d35', 'pk-9fc5', 'pk-b2cd'];
/** Every item the fixture carries, per study. */
const TEN_ITEMS = 10;
const OPEN_DBS = [];
const TEMP_ROOTS = [];

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `routing-evidence-${label}-`));
  TEMP_ROOTS.push(dir);
  return dir;
}

function open(dbPath, opts) {
  const db = store.openStore(dbPath, opts);
  OPEN_DBS.push(db);
  return db;
}

/** A value rounded to `dp` decimals (the goldens compare to 3 dp). */
function round(value, dp) {
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
}

/** A collector for the CLI's injected `out`/`err` streams. */
function sink() {
  const chunks = [];
  return { write: (text) => { chunks.push(text); }, text: () => chunks.join('') };
}

async function runCli(argv) {
  const out = sink();
  const err = sink();
  const code = await routingEvidence.main(argv, { out, err });
  return { code, out: out.text(), err: err.text() };
}

/* ------------------------------------------------------------------ *
 * helpers: a minimal valid study dir, mutated one rule at a time
 * ------------------------------------------------------------------ */

function reviewerStudy(overrides = {}) {
  return {
    format: 'routing-study/1',
    name: 'label-calibration',
    revision: 1,
    role: 'reviewer',
    condition: { tools: 'none' },
    incumbent: { model: 'incumbent-a', route: '' },
    stage: 'imported',
    graders: [{ id: 'g1', blind: true }],
    ...overrides,
  };
}

function reviewerRow(overrides = {}) {
  return {
    item: 'it-1',
    truth: 'defect',
    job: 'bugfix/judgement/ordinary',
    model: 'candidate-a',
    route: '',
    harness: '',
    effort: '',
    verdict: 'request_changes',
    cost_usd: 0.5,
    cost_source: 'study_file',
    ...overrides,
  };
}

/** Write one `routing-study/1` directory and return its path. `rawRows` are written verbatim. */
function writeStudyDir(label, { study = reviewerStudy(), rows = [reviewerRow()], labels = null, rawRows = null } = {}) {
  const dir = tempDir(label);
  fs.writeFileSync(path.join(dir, 'study.json'), `${JSON.stringify(study, null, 2)}\n`);
  const body = rawRows || rows.map((row) => JSON.stringify(row));
  fs.writeFileSync(path.join(dir, 'rows.jsonl'), `${body.join('\n')}\n`);
  if (labels) fs.writeFileSync(path.join(dir, 'labels.jsonl'), `${labels.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return dir;
}

/* ------------------------------------------------------------------ *
 * Import twice: 80 rows, then 0
 * ------------------------------------------------------------------ */

test('importing both fixture studies adds 80 rows, and a second import adds 0', () => {
  const db = open(path.join(tempDir('ac1a'), 'core.db'));
  const first = store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  const second = store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe')));
  assert.equal(first.added, 40, 'tools-none adds 40 rows');
  assert.equal(second.added, 40, 'tools-probe adds 40 rows');
  assert.equal(store.listMeasurements(db).length, 80, '80 measurements stored');

  const again = store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe')));
  assert.deepEqual({ added: again.added, skipped: again.skipped }, { added: 0, skipped: 40 }, 'the same study is idempotent by id');
  assert.equal(store.listMeasurements(db).length, 80, 'still 80 rows');
  assert.equal(store.listStudies(db).length, 2, 'one study row per (name, revision)');

  // The ids are the shapes and are a pure function of the identity tuple.
  const studies = store.listStudies(db);
  for (const study of studies) assert.match(study.id, /^rs_[0-9a-f]{12}$/);
  for (const row of store.listMeasurements(db)) assert.match(row.id, /^rm_[0-9a-f]{16}$/);
  // The import order does not change the item set (the screen is symmetric).
  assert.deepEqual(store.listMeasurements(db, { role: 'reviewer' }).length, 80);
  assert.deepEqual(store.listMeasurements(db, { role: 'lead' }), []);
});

test('the same study imported into a fresh db lands the same ids (order-independent identity)', () => {
  const one = open(path.join(tempDir('ac1a-order-1'), 'core.db'));
  store.importStudy(one, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  store.importStudy(one, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe')));
  const two = open(path.join(tempDir('ac1a-order-2'), 'core.db'));
  store.importStudy(two, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe')));
  store.importStudy(two, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  const ids = (db) => store.listMeasurements(db).map((row) => row.id).sort();
  assert.deepEqual(ids(one), ids(two), 'ids depend on the data, not on the import order');
});

/* ------------------------------------------------------------------ *
 * No uuid-shaped session id reaches a TEXT column; the importer refuses one
 * ------------------------------------------------------------------ */

test('no TEXT column of any routing table holds a uuid-shaped string', () => {
  const db = open(path.join(tempDir('ac1b'), 'core.db'));
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe')));

  let scanned = 0;
  for (const table of store.ROUTING_TABLES) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    for (const row of db.prepare(`SELECT * FROM ${table}`).all()) {
      for (const column of columns) {
        const value = row[column.name];
        if (typeof value !== 'string') continue;
        scanned += 1;
        assert.equal(UUID_RE.test(value), false, `${table}.${column.name} looks like a session id: ${value}`);
      }
    }
  }
  assert.ok(scanned > 100, `the scan actually covered the store (${scanned} strings)`);
});

test('a uuid-shaped value anywhere in the input is refused (study.json, rows.jsonl, labels.jsonl)', () => {
  const uuid = '00000000-0000-4000-8000-000000000000';
  const cases = [
    ['study.json', { study: reviewerStudy({ name: `calib-${uuid}` }) }, /uuid_shaped_value/],
    ['rows.jsonl model', { rows: [reviewerRow({ model: uuid })] }, /uuid_shaped_value/],
    ['rows.jsonl nested', { rows: [reviewerRow({ findings: [{ grade: 'right', evidence_kind: uuid }] })] }, /uuid_shaped_value/],
    ['labels.jsonl', { labels: [{ item: 'it-1', label_quality: 'gap', reason: uuid }] }, /uuid_shaped_value/],
  ];
  for (const [label, overrides, expected] of cases) {
    const parsed = parseStudyDir(writeStudyDir(`ac1b-${label.replace(/[^a-z]/gi, '')}`, overrides));
    assert.equal(parsed.study, null, `${label}: no study is produced`);
    assert.equal(parsed.refusals.length, 1, `${label}: exactly one refusal`);
    assert.match(parsed.refusals[0].reason, expected);
    assert.equal(parsed.refusals[0].file, label.startsWith('study') ? 'study.json' : label.split(' ')[0]);
  }
  // …and `importStudy` refuses the whole bundle rather than writing a partial study.
  const db = open(path.join(tempDir('ac1b-import'), 'core.db'));
  const refused = parseStudyDir(writeStudyDir('ac1b-refuse', { rows: [reviewerRow({ model: uuid })] }));
  assert.throws(() => store.importStudy(db, refused), (error) => error.name === 'RefusalError');
  assert.equal(store.listMeasurements(db).length, 0, 'nothing was written');
});

/* ------------------------------------------------------------------ *
 * The screen marks exactly three items
 * ------------------------------------------------------------------ */

test('after both studies, exactly pk-1d35, pk-9fc5, pk-b2cd are suspect', () => {
  const db = open(path.join(tempDir('ac1c'), 'core.db'));
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe')));

  const studies = store.listStudies(db);
  assert.equal(studies.length, 2);
  const suspect = new Set();
  for (const study of studies) {
    const labels = store.listLabels(db, study.id);
    assert.equal(labels.length, TEN_ITEMS, 'every item carries a label');
    const judged = labels.filter((label) => label.label_quality !== 'ok');
    for (const label of judged) {
      suspect.add(label.item_id);
      assert.match(label.reason, /^unanimous_wrong:/, 'the screen names the condition that fired');
      assert.equal(label.adjudicated_by, null);
    }
    // The item is excluded in EVERY condition, so both studies exclude the same three items.
    assert.deepEqual(judged.map((label) => label.item_id).sort(), SUSPECT_ITEMS, `${study.name} excludes the three items`);
    assert.equal(labels.filter((label) => label.label_quality === 'ok').length, TEN_ITEMS - SUSPECT_ITEMS.length, '7 of 10 stay judgeable');
  }
  assert.deepEqual([...suspect].sort(), SUSPECT_ITEMS);
  // The condition named is the one where the unanimity was observed, in sorted order.
  const byStudy = (name) => store.listLabels(db, store.getStudy(db, name).id);
  assert.deepEqual(
    byStudy('reviewer-calibration-tools-probe').filter((l) => l.item_id === 'pk-1d35').map((l) => l.reason),
    ['unanimous_wrong:tools=probe'],
  );
  assert.deepEqual(
    byStudy('reviewer-calibration-tools-none').filter((l) => l.item_id === 'pk-9fc5').map((l) => l.reason),
    ['unanimous_wrong:tools=none'],
  );
});

test('unanimous-RIGHT items stay in, and a task-truth item is never screened', () => {
  const db = open(path.join(tempDir('ac1c-right'), 'core.db'));
  // Every reviewer approves a control item => the reviewers agree with the label => judgeable.
  const agree = writeStudyDir('ac1c-agree', {
    rows: ['m1', 'm2'].map((model) => reviewerRow({ model, truth: 'control', verdict: 'approve' })),
  });
  // Same shape, but the truth carries no oracle: it can never be "unanimously wrong".
  const task = writeStudyDir('ac1c-task', {
    study: reviewerStudy({ name: 'task-study' }),
    rows: ['m1', 'm2'].map((model) => reviewerRow({ model, truth: 'task', verdict: 'request_changes' })),
  });
  store.importStudy(db, parseStudyDir(agree));
  store.importStudy(db, parseStudyDir(task));
  for (const study of store.listStudies(db)) {
    // One label per ITEM (the item is the unit), both of them judgeable.
    const labels = store.listLabels(db, study.id);
    assert.deepEqual(labels.map((label) => [label.item_id, label.label_quality]), [['it-1', 'ok']], `${study.name} keeps the item`);
  }
});

/* ------------------------------------------------------------------ *
 * Dry run writes nothing
 * ------------------------------------------------------------------ */

test('--dry-run reports the same counts and writes nothing', () => {
  const dbPath = path.join(tempDir('ac1d'), 'core.db');
  const db = open(dbPath);
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  const before = { rows: store.listMeasurements(db).length, studies: store.listStudies(db).length, labels: store.listLabels(db, store.getStudy(db, 'reviewer-calibration-tools-none').id).length };

  const probe = parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe'));
  const dry = store.importStudy(db, probe, { dryRun: true });
  assert.deepEqual(dry, { added: 40, skipped: 0, suspect: SUSPECT_ITEMS }, 'the dry run predicts the import');
  assert.deepEqual(
    { rows: store.listMeasurements(db).length, studies: store.listStudies(db).length, labels: store.listLabels(db, store.getStudy(db, 'reviewer-calibration-tools-none').id).length },
    before,
    'no row, study or label changed',
  );
  // The CLI's own --dry-run path writes nothing either (same db file, reopened).
  db.close();
  const size = fs.statSync(dbPath).size;
  return runCli(['import', '--study-root', path.join(FIXTURE_ROOT, 'tools-probe'), '--db', dbPath, '--dry-run']).then((result) => {
    assert.equal(result.code, 0);
    assert.match(result.out, /^dry-run: added 40, skipped 0, suspect 3/);
    const after = open(dbPath);
    assert.equal(store.listMeasurements(after).length, before.rows, 'the CLI dry run added nothing');
    assert.equal(fs.statSync(dbPath).size, size, 'the file did not grow');
  });
});

/* ------------------------------------------------------------------ *
 * A fair-compare run: oracle-gap items import as suspect
 * ------------------------------------------------------------------ */

/** Build a tiny synthetic fair-compare run + hidden run, with grades per task. */
function writeFairCompareRun({ tasks }) {
  const stateRoot = tempDir('fc');
  const runRoot = path.join(stateRoot, 'fair-compare', 'run-1');
  const hiddenRoot = hiddenRootFor(runRoot);
  const map = {};
  for (const { taskId, arm, head, resolved, failures, costUsd, leadModel, effort } of tasks) {
    const dir = path.join(runRoot, 'arms', taskId, arm);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({
      status: 'ready',
      taskId,
      arm,
      head,
      costUsd,
      conditions: { leadModel, effort },
      // Deliberately present, and deliberately never imported.
      leadSessionId: '00000000-0000-4000-8000-000000000000',
    }, null, 2));
    const blindId = blindIdFor(7, taskId, head);
    map[blindId] = [{ taskId, arm, which: 'final' }];
    const gradeDir = path.join(hiddenRoot, 'blind', blindId);
    fs.mkdirSync(gradeDir, { recursive: true });
    fs.writeFileSync(path.join(gradeDir, 'grade.json'), JSON.stringify({
      resolved,
      f2p: { pass: 0, fail: failures.length, failed: failures.map((f) => f.name), failures },
      p2p: { pass: 2, fail: 0, failed: [], failures: [] },
      rerun: false,
      reruns: [],
    }));
  }
  sealMap({ hiddenRoot, map });
  return { runRoot, hiddenRoot, map };
}

test('an item whose F2P failures are all oracle_gap_candidate imports as suspect', () => {
  const { runRoot, hiddenRoot } = writeFairCompareRun({
    tasks: [
      {
        taskId: 't-oracle-gap', arm: 'OO', head: 'head-1', resolved: false, leadModel: 'candidate-a', effort: 'high',
        costUsd: { usd: 1.25 }, failures: [{ name: 'a.test.js', file: 'a.test.js', failureClass: 'oracle_gap_candidate' }],
      },
      {
        taskId: 't-behaviour', arm: 'OL', head: 'head-2', resolved: false, leadModel: 'candidate-b', effort: 'low',
        costUsd: { usd: 0.5 }, failures: [{ name: 'b.test.js', file: 'b.test.js', failureClass: 'behaviour' }],
      },
    ],
  });
  const bundle = parseFairCompareRun({
    runRoot,
    hiddenRoot,
    role: 'lead',
    job: 'bugfix/judgement/ordinary',
    condition: { tools: 'probe', prompt: 'v3' },
    incumbent: { model: 'incumbent-a' },
  });
  assert.deepEqual(bundle.refusals, []);
  assert.deepEqual(bundle.labels, [{ item: 't-oracle-gap', labelQuality: 'suspect', reason: 'oracle_gap_candidate' }]);
  assert.deepEqual(bundle.study.condition, { tools: 'probe', prompt: 'v3' });
  assert.equal(bundle.study.role, 'lead');

  const db = open(path.join(tempDir('ac1e'), 'core.db'));
  const result = store.importStudy(db, bundle);
  assert.deepEqual(result, { added: 2, skipped: 0, suspect: ['t-oracle-gap'] });
  const labels = store.listLabels(db, store.getStudy(db, 'fair-compare:run-1').id);
  assert.deepEqual(labels.map((l) => [l.item_id, l.label_quality, l.reason]), [
    ['t-behaviour', 'ok', ''],
    ['t-oracle-gap', 'suspect', 'oracle_gap_candidate'],
  ]);

  // The row shape: role lead, resolved from the grade, model + cost from the record.
  const rows = store.listMeasurements(db, { role: 'lead', job: 'bugfix/judgement/ordinary', conditionKey: 'prompt=v3;tools=probe' });
  assert.equal(rows.length, 2, 'the condition key is canonicalised (keys sorted)');
  const gap = rows.find((row) => row.item_id === 't-oracle-gap');
  assert.equal(gap.model, 'candidate-a');
  assert.equal(gap.resolved, 0);
  assert.equal(gap.cost_usd, 1.25);
  assert.equal(gap.cost_source, 'usage_ledger');
  assert.equal(gap.effort, 'high');
  assert.deepEqual(JSON.parse(gap.findings_json), [{ grade: null, evidence_kind: 'oracle_gap_candidate' }]);
  assert.match(JSON.parse(gap.provenance_json).sha256, /^[0-9a-f]{64}$/);
  // The record's session id never crossed over.
  assert.equal(UUID_RE.test(JSON.stringify(rows)), false);
});

test('the CLI runs the adapter end to end (--adapter fair-compare)', async () => {
  const { runRoot, hiddenRoot } = writeFairCompareRun({
    tasks: [{
      taskId: 't-1', arm: 'OO', head: 'head-1', resolved: true, leadModel: 'candidate-a', effort: '',
      costUsd: 0.25, failures: [],
    }],
  });
  const dbPath = path.join(tempDir('ac1e-cli'), 'core.db');
  const result = await runCli([
    'import', '--study-root', runRoot, '--adapter', 'fair-compare', '--db', dbPath,
    '--role', 'lead', '--job', 'bugfix/judgement/ordinary', '--condition', 'tools=probe',
    '--incumbent', 'incumbent-a', '--hidden-root', hiddenRoot,
  ]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^added 1, skipped 0, suspect 0/);
  const db = open(dbPath);
  assert.equal(store.listMeasurements(db, { role: 'lead' }).length, 1);
  // The hidden root is derivable, so --hidden-root is optional.
  const again = await runCli([
    'import', '--study-root', runRoot, '--adapter', 'fair-compare', '--db', dbPath,
    '--role', 'lead', '--job', 'bugfix/judgement/ordinary', '--condition', 'tools=probe', '--incumbent', 'incumbent-a',
  ]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /^added 0, skipped 1/);
});

test('the adapter refuses a run it cannot grade, and a tampered map', () => {
  const { runRoot, hiddenRoot } = writeFairCompareRun({
    tasks: [{ taskId: 't-1', arm: 'OO', head: 'head-1', resolved: true, leadModel: 'candidate-a', effort: '', costUsd: 1, failures: [] }],
  });
  const opts = { role: 'lead', job: 'bugfix/judgement/ordinary', condition: {}, incumbent: { model: 'incumbent-a' } };

  // (a) the map is sealed — editing it is refused rather than silently joined
  const mapPath = path.join(hiddenRoot, 'blind', 'map.json');
  const sealed = fs.readFileSync(mapPath, 'utf8');
  fs.writeFileSync(mapPath, sealed.replace('"OO"', '"EVIL"'));
  const tampered = parseFairCompareRun({ ...opts, runRoot, hiddenRoot });
  assert.equal(tampered.study, null);
  assert.match(tampered.refusals[0].reason, /blind_map_unreadable:map_tampered/);
  fs.writeFileSync(mapPath, sealed);

  // (b) an ungraded arm is a refusal naming the record, not a silent skip
  const gradeFile = fs.readdirSync(path.join(hiddenRoot, 'blind')).find((name) => name.startsWith('h_'));
  fs.rmSync(path.join(hiddenRoot, 'blind', gradeFile, 'grade.json'));
  const ungraded = parseFairCompareRun({ ...opts, runRoot, hiddenRoot });
  assert.equal(ungraded.study, null);
  assert.match(ungraded.refusals[0].reason, /^grade_missing:h_/);
  assert.match(ungraded.refusals[0].file, /^arms\/t-1\/OO\/record\.json$/);

  // (c) a run with nothing graded at all is a refusal, not an empty study
  const emptyRun = path.join(tempDir('fc-empty'), 'fair-compare', 'run-empty');
  fs.mkdirSync(path.join(emptyRun, 'arms'), { recursive: true });
  const empty = parseFairCompareRun({ ...opts, runRoot: emptyRun });
  assert.equal(empty.study, null);
  assert.equal(empty.refusals[0].reason, 'no_graded_arms');

  // (d) an invalid job/role/incumbent is caught before any file is read
  assert.equal(parseFairCompareRun({ ...opts, runRoot, job: 'class=not-a-class' }).refusals[0].reason, 'job_invalid:"class=not-a-class"');
  assert.equal(parseFairCompareRun({ runRoot, job: 'bugfix/judgement/ordinary', incumbent: { model: 'x' }, role: 'nope' }).refusals[0].reason, 'role_invalid:"nope"');
  assert.equal(parseFairCompareRun({ runRoot, role: 'lead', job: 'bugfix/judgement/ordinary' }).refusals[0].reason, 'incumbent_model_missing');
});

/* ------------------------------------------------------------------ *
 * One refusal per rule
 * ------------------------------------------------------------------ */

test('every validation rule refuses with its file and line', () => {
  const uuid = '00000000-0000-4000-8000-000000000000';
  const cases = [
    ['unknown format', { study: reviewerStudy({ format: 'routing-study/2' }) }, 'study.json', /^unknown_format:/, 1],
    ['role outside the enums', { study: reviewerStudy({ role: 'em' }) }, 'study.json', /^role_invalid:/, 1],
    ['stage outside the enums', { study: reviewerStudy({ stage: 'someday' }) }, 'study.json', /^stage_invalid:/, 1],
    ['truth outside the enums', { rows: [reviewerRow({ truth: 'flaky' })] }, 'rows.jsonl', /^truth_invalid:/, 1],
    ['verdict outside the enums', { rows: [reviewerRow({ verdict: 'lgtm' })] }, 'rows.jsonl', /^verdict_invalid:/, 1],
    ['a reviewer row without verdict', { rows: [reviewerRow({ verdict: undefined })] }, 'rows.jsonl', /^reviewer_verdict_missing$/, 1],
    ['a lead row without resolved', { study: reviewerStudy({ role: 'lead' }), rows: [reviewerRow({ verdict: undefined, resolved: undefined })] }, 'rows.jsonl', /^resolved_missing$/, 1],
    ['a non-boolean resolved', { study: reviewerStudy({ role: 'lead' }), rows: [reviewerRow({ verdict: undefined, resolved: 'yes' })] }, 'rows.jsonl', /^resolved_not_boolean$/, 1],
    ['a duplicate (item, model, route, harness)', { rows: [reviewerRow(), reviewerRow({ verdict: 'approve' })] }, 'rows.jsonl', /^duplicate_row$/, 2],
    ['a job that is neither a cell nor class=…', { rows: [reviewerRow({ job: 'bugfix/judgement' })] }, 'rows.jsonl', /^job_invalid:/, 1],
    ['an unknown work_type in the cell', { rows: [reviewerRow({ job: 'vibes/judgement/ordinary' })] }, 'rows.jsonl', /^job_invalid:/, 1],
    ['an unknown worker task class', { study: reviewerStudy({ role: 'worker' }), rows: [reviewerRow({ job: 'class=nap', resolved: true, verdict: undefined })] }, 'rows.jsonl', /^job_invalid:/, 1],
    ['a cell where a worker class belongs', { study: reviewerStudy({ role: 'worker' }), rows: [reviewerRow({ job: 'bugfix/judgement/ordinary', resolved: true, verdict: undefined })] }, 'rows.jsonl', /^job_invalid:/, 1],
    ['a uuid-shaped string', { rows: [reviewerRow({ model: uuid })] }, 'rows.jsonl', /^uuid_shaped_value:/, 1],
    ['a malformed JSONL line', { rawRows: ['{not json'] }, 'rows.jsonl', /^row_not_json$/, 1],
    ['a JSONL line that is not an object', { rawRows: ['"a string"'] }, 'rows.jsonl', /^row_not_object$/, 1],
    ['a missing cost_source', { rows: [reviewerRow({ cost_source: undefined })] }, 'rows.jsonl', /^cost_source_invalid:/, 1],
    ['a bad finding grade', { rows: [reviewerRow({ findings: [{ grade: 'great' }] })] }, 'rows.jsonl', /^finding_grade_invalid:/, 1],
    ['a missing item', { rows: [reviewerRow({ item: undefined })] }, 'rows.jsonl', /^item_missing$/, 1],
    ['a labels.jsonl line with an unknown quality', { labels: [{ item: 'it-1', label_quality: 'meh' }] }, 'labels.jsonl', /^label_quality_invalid:/, 1],
  ];
  for (const [index, [label, overrides, file, expected, line]] of cases.entries()) {
    const parsed = parseStudyDir(writeStudyDir(`ac1f-${index}`, overrides));
    assert.equal(parsed.study, null, `${label}: the study is refused`);
    assert.equal(parsed.refusals.length, 1, `${label}: exactly one refusal, got ${JSON.stringify(parsed.refusals)}`);
    assert.equal(parsed.refusals[0].file, file, label);
    assert.equal(parsed.refusals[0].line, line, `${label}: the line names where it happened`);
    assert.match(parsed.refusals[0].reason, expected, label);
  }

  // A missing directory / missing study.json is a refusal too, never a throw.
  const missing = parseStudyDir(path.join(tempDir('ac1f-missing'), 'nope'));
  assert.equal(missing.study, null);
  assert.match(missing.refusals[0].reason, /^study_json_unreadable:/);
});

test('refusals stop at 20, and a valid study produces none', () => {
  const rows = [];
  for (let i = 0; i < 30; i += 1) rows.push(reviewerRow({ item: `it-${i}`, truth: 'flaky' }));
  const parsed = parseStudyDir(writeStudyDir('ac1f-cap', { rows }));
  assert.equal(parsed.refusals.length, MAX_REFUSALS, 'the refusal list is capped at 20');
  assert.deepEqual(parsed.rows, [], 'no row is collected from a refused study');
  assert.equal(MAX_REFUSALS, 20);

  const ok = parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none'));
  assert.deepEqual(ok.refusals, []);
  assert.equal(ok.rows.length, 40);
  assert.deepEqual(ok.labels, []);
  assert.equal(ok.study.conditionKey, 'tools=none');
  assert.equal(ok.study.role, 'reviewer');
  assert.equal(ok.study.incumbent.model, 'claude-opus-5-5');
});

test('the CLI prints the refusals and exits 2', async () => {
  const dir = writeStudyDir('ac1f-cli', { rows: [reviewerRow({ job: 'nope/nope/nope' })] });
  const result = await runCli(['import', '--study-root', dir, '--db', path.join(tempDir('ac1f-cli-db'), 'core.db')]);
  assert.equal(result.code, 2);
  assert.match(result.err, /1 validation error\(s\)/);
  assert.match(result.err, /rows\.jsonl:1: job_invalid:/);
  assert.equal(result.out, '');
  assert.equal(fs.existsSync(path.join(tempDir('ac1f-cli-db'), 'core.db')), false, 'a refused import does not even create the file');
});

/* ------------------------------------------------------------------ *
 * A db without the routing tables reads empty
 * ------------------------------------------------------------------ */

test('reads on a db with no routing_* tables return empty and never throw', () => {
  const Database = require('better-sqlite3');
  const dbPath = path.join(tempDir('ac1g'), 'core.db');
  const raw = new Database(dbPath);
  raw.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
  raw.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run('sess-1');
  assert.deepEqual(store.listStudies(raw), []);
  assert.deepEqual(store.listMeasurements(raw), []);
  assert.deepEqual(store.listMeasurements(raw, { role: 'reviewer', job: 'bugfix/judgement/ordinary' }), []);
  assert.deepEqual(store.listLabels(raw, 'rs_000000000000'), []);
  assert.equal(store.getStudy(raw, 'anything'), null);
  assert.equal(store.hasRoutingTables(raw), false);
  raw.close();

  // A read-only open of an ABSENT file is the same answer, not an ENOENT.
  const missing = open(path.join(tempDir('ac1g-missing'), 'core.db'), { readonly: true });
  assert.deepEqual(store.listStudies(missing), []);
  assert.deepEqual(store.listMeasurements(missing), []);
  assert.throws(() => store.importStudy(missing, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none'))), /read-only/);
});

test('the CLI import into a fresh temp db creates the tables via the v93 ensure (the CTM norm)', async () => {
  const dbPath = path.join(tempDir('ac1g-fresh'), 'nested', 'core.db');
  const result = await runCli(['import', '--study-root', path.join(FIXTURE_ROOT, 'tools-none'), '--db', dbPath]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^added 40, skipped 0, suspect 2/);
  const db = open(dbPath);
  for (const table of store.ROUTING_TABLES) assert.equal(store.hasTable(db, table), true, `${table} was created`);
  // Idempotent: the ensure is a second-call no-op, so opening again changes nothing.
  const before = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'routing_measurements'").get().sql;
  store.openStore(dbPath).close();
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'routing_measurements'").get().sql, before);
  assert.equal(v93.ROUTING_MEASUREMENTS_DDL.includes('CREATE TABLE IF NOT EXISTS routing_studies'), true);
});

test('the migration is the documented DDL and refuses without a getDb seam', () => {
  assert.throws(() => v93.ensureRoutingMeasurementsSchema(), TypeError);
  assert.throws(() => v93.ensureRoutingMeasurementsSchema({}), TypeError);
  const DDL = v93.ROUTING_MEASUREMENTS_DDL;
  for (const fragment of [
    'role IN (\'lead\',\'worker\',\'reviewer\')',
    'stage IN (\'stage1\',\'stage2\',\'full\',\'imported\')',
    'truth IN (\'defect\',\'control\',\'task\')',
    'label_quality IN (\'ok\',\'suspect\',\'gap\')',
    'verdict IN (\'approve\',\'request_changes\')',
    'cost_source IN (\'usage_ledger\',\'budget_ledger\',\'study_file\')',
    'CREATE INDEX IF NOT EXISTS routing_measurements_key ON routing_measurements(role, job, condition_key)',
    'UNIQUE (name, revision)',
  ]) assert.ok(DDL.includes(fragment), `the DDL keeps ${fragment}`);
});

/* ------------------------------------------------------------------ *
 * No model/route/provider name in the shipped source
 * ------------------------------------------------------------------ */

test('the fixture model ids appear in no non-test source file', () => {
  const modelIds = ['claude-opus-5-5', 'deepseek-v4p1-flash', 'glm-5.2', 'kimi-k3.1-pro'];
  // The project's own script directory, probed rather than spelled (tools/layout-literal-lint.js).
  const binDir = projectBinDir(path.join(__dirname, '..'));
  const files = [path.join(binDir, 'routing-evidence.js')];
  const libDir = path.join(binDir, 'lib', 'routing-evidence');
  for (const name of fs.readdirSync(libDir)) files.push(path.join(libDir, name));
  assert.ok(files.length >= 4, 'the CLI plus its library modules');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const id of modelIds) assert.equal(text.includes(id), false, `${path.basename(file)} names ${id}`);
  }
  // …and the fixture itself is what carries them (so the grep above is meaningful).
  const fixture = fs.readFileSync(path.join(FIXTURE_ROOT, 'tools-none', 'rows.jsonl'), 'utf8');
  for (const id of modelIds) assert.equal(fixture.includes(id), true, `the fixture carries ${id}`);
});

/* ------------------------------------------------------------------ *
 * Adjudication (`label`) and the remaining shapes
 * ------------------------------------------------------------------ */

test('label: an adjudication moves an item out of suspect and survives a re-import', async () => {
  const dbPath = path.join(tempDir('label'), 'core.db');
  const db = open(dbPath);
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  const studyId = store.getStudy(db, 'reviewer-calibration-tools-none').id;

  // The CLI accepts an id or a name.
  const byName = await runCli(['label', '--study', 'reviewer-calibration-tools-none', '--item', 'pk-b2cd', '--quality', 'ok', '--note', 'defect is not visible from the code alone', '--db', dbPath]);
  assert.equal(byName.code, 0, byName.err);
  assert.match(byName.out, /pk-b2cd: ok \(adjudicated\)/);
  const row = store.listLabels(db, studyId).find((label) => label.item_id === 'pk-b2cd');
  assert.equal(row.label_quality, 'ok');
  assert.equal(row.adjudicated_by, 'owner');
  assert.match(row.adjudicated_at, /^\d{4}-\d{2}-\d{2} /);
  assert.equal(row.reason, 'defect is not visible from the code alone');

  // Never downgrade an adjudicated ok — a re-import leaves it alone.
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-probe')));
  const after = store.listLabels(db, studyId).find((label) => label.item_id === 'pk-b2cd');
  assert.equal(after.label_quality, 'ok', 'the adjudication survived the screen');
  assert.equal(after.adjudicated_by, 'owner');
  // The other two items are still excluded by the screen.
  assert.deepEqual(
    store.listLabels(db, studyId).filter((l) => l.label_quality !== 'ok').map((l) => l.item_id),
    ['pk-1d35', 'pk-9fc5'],
  );
});

test('label: the CLI refuses an unknown item, an unknown study and a bad quality', async () => {
  const dbPath = path.join(tempDir('label-fail'), 'core.db');
  const db = open(dbPath);
  store.importStudy(db, parseStudyDir(path.join(FIXTURE_ROOT, 'tools-none')));
  const studyId = store.getStudy(db, 'reviewer-calibration-tools-none').id;

  const badItem = await runCli(['label', '--study', studyId, '--item', 'pk-nope', '--quality', 'ok', '--db', dbPath]);
  assert.equal(badItem.code, 2);
  assert.match(badItem.err, /no item pk-nope in study rs_/);
  assert.equal(store.listLabels(db, studyId).length, TEN_ITEMS, 'nothing was written');

  const badStudy = await runCli(['label', '--study', 'no-such-study', '--item', 'pk-b2cd', '--quality', 'ok', '--db', dbPath]);
  assert.equal(badStudy.code, 2);
  assert.match(badStudy.err, /no study no-such-study/);

  const suspectQuality = await runCli(['label', '--study', studyId, '--item', 'pk-b2cd', '--quality', 'suspect', '--db', dbPath]);
  assert.equal(suspectQuality.code, 64, 'suspect is the screen own verdict, not an adjudication');
  const missingNote = await runCli(['label', '--study', studyId, '--item', 'pk-b2cd', '--quality', 'gap', '--db', dbPath]);
  assert.equal(missingNote.code, 0, missingNote.err);
  const gap = store.setLabel(db, { studyId, itemId: 'pk-1d35', quality: 'gap', note: 'flagged code is line-identical to the gold patch' });
  assert.equal(gap.label_quality, 'gap');
  assert.equal(gap.truth, 'control', 'the study own truth is preserved');
  assert.throws(() => store.setLabel(db, { studyId, itemId: 'pk-1d35', quality: 'nope' }), /quality must be one of/);
});

/* ------------------------------------------------------------------ *
 * Grader agreement (`kappa`)
 * ------------------------------------------------------------------ */

/** A ten-row reviewer study, one graded finding per row, every row the incumbent. */
const KAPPA_GRADES = ['right', 'right', 'right', 'partly', 'partly', 'wrong', 'wrong', 'right', 'partly', 'wrong'];
const KAPPA_INCUMBENT = 'inc-a';

function kappaStudyDir(overrides = {}) {
  return writeStudyDir('kappa-study', {
    study: reviewerStudy({ name: 'kappa-study', incumbent: { model: KAPPA_INCUMBENT, route: '' } }),
    rows: KAPPA_GRADES.map((grade, i) => reviewerRow({
      item: `it-${i}`, truth: 'task', model: KAPPA_INCUMBENT, findings: [{ grade, evidence_kind: null }],
    })),
    ...overrides,
  });
}

/** The second grader is the first grader with exactly one row flipped (it-2: right → partly). */
function kappaSecondGrades(flip = 2) {
  return KAPPA_GRADES.map((grade, i) => ({ item: `it-${i}`, model: KAPPA_INCUMBENT, grade: i === flip ? 'partly' : grade }));
}

/** Write a second-grades JSON file (`value` written verbatim) and return its path. */
function writeSecondGrades(label, value) {
  const file = path.join(tempDir(label), 'second.json');
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

test('kappa writes kappa / kappa_4way / kappa_n, and rules then gates on it', async () => {
  const dbPath = path.join(tempDir('kappa-write'), 'core.db');
  const db = open(dbPath);
  assert.deepEqual(store.importStudy(db, parseStudyDir(kappaStudyDir())), { added: 10, skipped: 0, suspect: [] });
  const studyId = store.getStudy(db, 'kappa-study').id;
  assert.equal(JSON.parse(store.getStudy(db, 'kappa-study').grader_json).kappa, null, 'no κ before the verb runs');

  const file = writeSecondGrades('kappa-second', kappaSecondGrades());
  const result = await runCli(['kappa', '--study', 'kappa-study', '--second-grades', file, '--db', dbPath]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /kappa 0\.783 \(right-vs-not, gating\), 0\.851 \(4-way\); pairs 10; coverage 10\/10 \(100%\)/);

  const grader = JSON.parse(store.getStudy(db, 'kappa-study').grader_json);
  assert.deepEqual(grader.graders, [{ id: 'g1', blind: true }], 'the study own graders survive the write');
  assert.equal(grader.rubric_sha256, null);
  assert.equal(round(grader.kappa, 3), 0.783, 'the right-vs-not κ is the gating one');
  assert.equal(round(grader.kappa_4way, 3), 0.851);
  assert.equal(grader.kappa_n, 10);

  // --json prints the same object the store now holds.
  const asJson = await runCli(['kappa', '--study', studyId, '--second-grades', file, '--json', '--db', dbPath]);
  assert.equal(asJson.code, 0, asJson.err);
  assert.deepEqual(JSON.parse(asJson.out), {
    study: studyId, name: 'kappa-study', kappa: grader.kappa, kappa_4way: grader.kappa_4way, kappa_n: 10, graded_n: 10, pairs: 10,
  });

  // κ 0.783 ≥ 0.6 with 100% coverage ⇒ the finding guardrails now GATE.
  const rules = await runCli(['rules', '--json', '--db', dbPath]);
  assert.equal(rules.code, 0, rules.err);
  assert.deepEqual(JSON.parse(rules.out).map((rule) => rule.findingGates), ['gating']);
});

test('a second grader covering < 20% of graded findings is refused, and nothing is written', async () => {
  const dbPath = path.join(tempDir('kappa-low'), 'core.db');
  const db = open(dbPath);
  store.importStudy(db, parseStudyDir(kappaStudyDir()));
  const before = store.getStudy(db, 'kappa-study').grader_json;

  // One second grade over ten graded findings = 10%.
  const file = writeSecondGrades('kappa-low-second', [{ item: 'it-0', model: KAPPA_INCUMBENT, grade: 'right' }]);
  const result = await runCli(['kappa', '--study', 'kappa-study', '--second-grades', file, '--db', dbPath]);
  assert.equal(result.code, 2, result.err);
  assert.match(result.err, /cover 1\/10 graded findings \(< 20%\): nothing written/);
  assert.equal(store.getStudy(db, 'kappa-study').grader_json, before, 'grader_json is untouched');

  // Exactly 20% (2 of 10) is enough once κ clears the bar — the boundary is inclusive.
  const okFile = writeSecondGrades('kappa-ok', kappaSecondGrades().slice(0, 2));
  const ok = await runCli(['kappa', '--study', 'kappa-study', '--second-grades', okFile, '--db', dbPath]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(store.getStudy(db, 'kappa-study').grader_json).kappa_n, 2);
});

test('kappa refuses an unknown row, an ungraded row, a uuid and a malformed file (exit 2, nothing written)', async () => {
  const dbPath = path.join(tempDir('kappa-refuse'), 'core.db');
  const db = open(dbPath);
  store.importStudy(db, parseStudyDir(kappaStudyDir()));
  const uuid = '00000000-0000-4000-8000-000000000000';
  const cases = [
    ['an unknown item', [{ item: 'nope', model: KAPPA_INCUMBENT, grade: 'right' }], /no row nope\/inc-a in study kappa-study/],
    ['an unknown model', [{ item: 'it-0', model: 'nope', grade: 'right' }], /no row it-0\/nope in study kappa-study/],
    ['a uuid-shaped value', [{ item: 'it-0', model: uuid, grade: 'right' }], /uuid_shaped_value/],
    ['a grade outside the four', [{ item: 'it-0', model: KAPPA_INCUMBENT, grade: 'great' }], /grade_invalid/],
    ['not an array', { item: 'it-0' }, /second_grades_not_array/],
    ['a duplicate (item, model)', [
      { item: 'it-0', model: KAPPA_INCUMBENT, grade: 'right' },
      { item: 'it-0', model: KAPPA_INCUMBENT, grade: 'wrong' },
    ], /duplicate_grade/],
  ];
  for (const [label, value, expected] of cases) {
    const file = writeSecondGrades(`kappa-refuse-${label.replace(/[^a-z]/gi, '')}`, value);
    const result = await runCli(['kappa', '--study', 'kappa-study', '--second-grades', file, '--db', dbPath]);
    assert.equal(result.code, 2, `${label}: exit 2`);
    assert.match(result.err, expected, label);
    assert.equal(JSON.parse(store.getStudy(db, 'kappa-study').grader_json).kappa, null, `${label}: nothing written`);
  }

  // A row the study carries but never graded cannot be compared — refused, not silently dropped.
  const ungraded = writeStudyDir('kappa-ungraded', {
    study: reviewerStudy({ name: 'kappa-ungraded', incumbent: { model: KAPPA_INCUMBENT, route: '' } }),
    rows: [reviewerRow({ item: 'it-0', truth: 'task', model: KAPPA_INCUMBENT, findings: [{ grade: null, evidence_kind: null }] })],
  });
  store.importStudy(db, parseStudyDir(ungraded));
  const file = writeSecondGrades('kappa-ungraded-second', [{ item: 'it-0', model: KAPPA_INCUMBENT, grade: 'right' }]);
  const result = await runCli(['kappa', '--study', 'kappa-ungraded', '--second-grades', file, '--db', dbPath]);
  assert.equal(result.code, 2);
  assert.match(result.err, /it-0\/inc-a has no graded finding to compare/);

  // An unknown study is a refusal too, never a crash.
  const unknown = await runCli(['kappa', '--study', 'no-such-study', '--second-grades', file, '--db', dbPath]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /no study no-such-study/);
});

test('kappa degenerate: a study whose graded findings agree by chance alone stores κ null', async () => {
  const dbPath = path.join(tempDir('kappa-degenerate'), 'core.db');
  const db = open(dbPath);
  // Every row graded `right`; the second grader also says `right` everywhere ⇒ pe = 1 ⇒ κ undefined.
  const dir = writeStudyDir('kappa-degenerate', {
    study: reviewerStudy({ name: 'kappa-degenerate', incumbent: { model: KAPPA_INCUMBENT, route: '' } }),
    rows: ['it-0', 'it-1'].map((item) => reviewerRow({ item, truth: 'task', model: KAPPA_INCUMBENT, findings: [{ grade: 'right', evidence_kind: null }] })),
  });
  store.importStudy(db, parseStudyDir(dir));
  const file = writeSecondGrades('kappa-degenerate-second', [
    { item: 'it-0', model: KAPPA_INCUMBENT, grade: 'right' },
    { item: 'it-1', model: KAPPA_INCUMBENT, grade: 'right' },
  ]);
  const result = await runCli(['kappa', '--study', 'kappa-degenerate', '--second-grades', file, '--db', dbPath]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /kappa null \(right-vs-not, gating\)/);
  const grader = JSON.parse(store.getStudy(db, 'kappa-degenerate').grader_json);
  assert.equal(grader.kappa, null, 'never NaN or Infinity');
  assert.equal(grader.kappa_n, 2);
});

test('parseSecondGrades: the file shapes it accepts and refuses', () => {
  const good = writeSecondGrades('parse-ok', [
    { item: 'it-0', model: 'm', grade: 'right' },
    { item: 'it-1', model: 'm', grade: 'harmful' },
  ]);
  const parsed = parseSecondGrades(good);
  assert.deepEqual(parsed.refusals, []);
  assert.deepEqual(parsed.grades, [
    { item: 'it-0', model: 'm', grade: 'right' },
    { item: 'it-1', model: 'm', grade: 'harmful' },
  ]);
  // A missing file reads as one refusal naming the path's base, never a throw.
  const missing = parseSecondGrades(path.join(tempDir('parse-missing'), 'nope.json'));
  assert.deepEqual(missing.grades, []);
  assert.match(missing.refusals[0].reason, /^second_grades_unreadable:/);
});

test('store.setGraderKappa keeps the study own grader list and refuses a read-only handle', () => {
  const dbPath = path.join(tempDir('setgrader'), 'core.db');
  const db = open(dbPath);
  store.importStudy(db, parseStudyDir(kappaStudyDir()));
  const studyId = store.getStudy(db, 'kappa-study').id;
  const updated = store.setGraderKappa(db, { studyId, kappa: 0.5, kappa4way: 0.4, kappaN: 7 });
  assert.deepEqual(JSON.parse(updated.grader_json), {
    graders: [{ id: 'g1', blind: true }], rubric_sha256: null, kappa: 0.5, kappa_4way: 0.4, kappa_n: 7,
  });
  assert.throws(() => store.setGraderKappa(open(path.join(tempDir('setgrader-ro'), 'core.db'), { readonly: true }), { studyId, kappa: 1, kappaN: 1 }), /read-only/);
  assert.throws(() => store.setGraderKappa(db, { studyId: 'rs_000000000000', kappa: 1, kappaN: 1 }), /no study rs_000000000000/);
});

test('CLI usage: unknown verb, missing arguments and a bad --condition exit 64', async () => {
  const dbPath = path.join(tempDir('usage'), 'core.db');
  const noCommand = await runCli([]);
  assert.equal(noCommand.code, 64);
  assert.match(noCommand.err, /a command is required/);

  const unknown = await runCli(['frobnicate']);
  assert.equal(unknown.code, 64);
  assert.match(unknown.err, /unknown command frobnicate/);

  const kappaNoStudy = await runCli(['kappa', '--second-grades', path.join(tempDir('kappa-usage'), 'second.json'), '--db', dbPath]);
  assert.equal(kappaNoStudy.code, 64, 'kappa requires --study');
  assert.match(kappaNoStudy.err, /--study is required/);

  const kappaNoFile = await runCli(['kappa', '--study', 'x', '--db', dbPath]);
  assert.equal(kappaNoFile.code, 64, 'kappa requires --second-grades');
  assert.match(kappaNoFile.err, /--second-grades is required/);

  const noRoot = await runCli(['import', '--db', dbPath]);
  assert.equal(noRoot.code, 64);
  assert.match(noRoot.err, /--study-root is required/);

  const badAdapter = await runCli(['import', '--study-root', FIXTURE_ROOT, '--adapter', 'csv', '--db', dbPath]);
  assert.equal(badAdapter.code, 64);
  assert.match(badAdapter.err, /--adapter must be one of study\|fair-compare/);

  const badCondition = await runCli(['import', '--study-root', FIXTURE_ROOT, '--adapter', 'fair-compare', '--role', 'lead', '--job', 'bugfix/judgement/ordinary', '--incumbent', 'x', '--condition', 'tools', '--db', dbPath]);
  assert.equal(badCondition.code, 64);
  assert.match(badCondition.err, /--condition entries must look like k=v/);

  const noJob = await runCli(['import', '--study-root', FIXTURE_ROOT, '--adapter', 'fair-compare', '--role', 'lead', '--incumbent', 'x', '--db', dbPath]);
  assert.equal(noJob.code, 64);
  assert.match(noJob.err, /--job is required/);

  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /routing-evidence\.js import/);

  assert.equal(path.basename(dbPath), 'core.db');
});

test('parsing shapes: the canonical condition key, job vocabulary and usd reading', () => {
  assert.equal(canonicalConditionKey({ tools: 'probe', prompt: 'v3' }), 'prompt=v3;tools=probe');
  assert.equal(canonicalConditionKey({ b: 1, a: 2 }), 'a=2;b=1');
  assert.equal(canonicalConditionKey({ a: null }), 'a=');
  assert.equal(canonicalConditionKey({}), '');
  assert.equal(canonicalConditionKey(undefined), '');

  assert.deepEqual([...TASK_CLASSES], ['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure']);
  assert.equal(TASK_CLASSES.includes('measure'), true);
  for (const job of ['bugfix/judgement/ordinary', 'docs/none/ordinary', 'feature/judgement/protected', 'ops/recipe/gate_tooling']) {
    assert.equal(isValidJob('lead', job), true, job);
    assert.equal(isValidJob('reviewer', job), true, job);
  }
  for (const job of ['bugfix/judgement', 'bugfix/judgement/ordinary/extra', 'vibes/judgement/ordinary', '', null, 'class=implement+risk=high']) {
    assert.equal(isValidJob('lead', job), false, `${job} is not a cell`);
  }
  assert.equal(isValidJob('worker', 'class=implement'), true);
  assert.equal(isValidJob('worker', 'class=implement+risk=high'), true);
  assert.equal(isValidJob('worker', 'class=test-fix+risk=low'), true);
  assert.equal(isValidJob('worker', 'class=implement+risk='), false);
  assert.equal(isValidJob('worker', 'class=IMPLEMENT'), false);
  assert.equal(isValidJob('worker', 'bugfix/judgement/ordinary'), false, 'a worker row keys on task_class');

  assert.equal(usdOf({ usd: 1.5, tokens: 10 }), 1.5);
  assert.equal(usdOf(2), 2);
  assert.equal(usdOf(null), null);
  assert.equal(usdOf({ no: 'usd' }), null);
  assert.equal(hiddenRootFor('/state/fair-compare/run-9'), path.join('/state', 'fair-compare-hidden', 'run-9'));
});

test('import shapes: an explicit labels.jsonl gap is kept, and cost/provenance round-trip', () => {
  const dir = writeStudyDir('shapes', {
    study: reviewerStudy({ name: 'shape-study', condition: { z: '1', a: '2' } }),
    rows: [reviewerRow({ item: 'it-1', model: 'candidate-a', cost_usd: 1.5 })],
    labels: [{ item: 'it-1', label_quality: 'gap', reason: 'not judgeable from the code alone' }],
  });
  const parsed = parseStudyDir(dir);
  assert.deepEqual(parsed.refusals, []);
  assert.deepEqual(parsed.rows[0].provenance, {
    file: 'rows.jsonl',
    sha256: parsed.rows[0].provenance.sha256,
    locator: 'line 1',
  });
  assert.match(parsed.rows[0].provenance.sha256, /^[0-9a-f]{64}$/);
  assert.equal(parsed.rows[0].resolved, null, 'a reviewer row carries no resolved flag');
  assert.equal(parsed.rows[0].findings.length, 0);

  const db = open(path.join(tempDir('shapes-db'), 'core.db'));
  assert.deepEqual(store.importStudy(db, parsed), { added: 1, skipped: 0, suspect: [] });
  const study = store.listStudies(db)[0];
  assert.equal(study.condition_key, 'a=2;z=1');
  assert.equal(study.incumbent_model, 'incumbent-a');
  assert.equal(study.stage, 'imported');
  const grader = JSON.parse(study.grader_json);
  assert.deepEqual(grader.graders, [{ id: 'g1', blind: true }]);
  assert.equal(grader.kappa, null);
  const row = store.listMeasurements(db)[0];
  assert.equal(row.verdict, 'request_changes');
  assert.equal(row.resolved, null);
  assert.equal(row.best_grade, 'none', 'an ungraded row reads as none, not null');
  assert.equal(row.cost_usd, 1.5);
  assert.equal(row.cost_source, 'study_file');
  assert.deepEqual(JSON.parse(row.provenance_json).locator, 'line 1');
  const label = store.listLabels(db, study.id)[0];
  assert.deepEqual([label.truth, label.label_quality, label.reason], ['defect', 'gap', 'not judgeable from the code alone']);
});

test('import shapes: a lead study screens on resolved, and best_grade follows the best finding', () => {
  const dir = writeStudyDir('lead-shape', {
    study: reviewerStudy({ name: 'lead-study', role: 'lead' }),
    rows: [
      { item: 't-1', truth: 'defect', job: 'bugfix/judgement/ordinary', model: 'candidate-a', resolved: false, cost_usd: 0.1, cost_source: 'usage_ledger' },
      { item: 't-1', truth: 'defect', job: 'bugfix/judgement/ordinary', model: 'candidate-b', resolved: true, cost_usd: 0.2, cost_source: 'usage_ledger', findings: [{ grade: 'partly', evidence_kind: 'behaviour' }] },
    ],
  });
  const parsed = parseStudyDir(dir);
  assert.deepEqual(parsed.refusals, []);
  const db = open(path.join(tempDir('lead-shape-db'), 'core.db'));
  assert.deepEqual(store.importStudy(db, parsed), { added: 2, skipped: 0, suspect: [] }, 'candidate-b resolved the defect, so the pair is not unanimous');
  const rows = store.listMeasurements(db, { role: 'lead', job: 'bugfix/judgement/ordinary' });
  assert.deepEqual(rows.map((row) => row.best_grade).sort(), ['none', 'partly']);

  // Flip candidate-b: now BOTH disagree with the truth (a defect must not resolve), so the item is out.
  const dir2 = writeStudyDir('lead-shape-2', {
    study: reviewerStudy({ name: 'lead-study-2', role: 'lead' }),
    rows: [
      { item: 't-1', truth: 'defect', job: 'bugfix/judgement/ordinary', model: 'candidate-a', resolved: true, cost_source: 'usage_ledger' },
      { item: 't-1', truth: 'defect', job: 'bugfix/judgement/ordinary', model: 'candidate-b', resolved: true, cost_source: 'usage_ledger' },
    ],
  });
  const db2 = open(path.join(tempDir('lead-shape-db-2'), 'core.db'));
  const result = store.importStudy(db2, parseStudyDir(dir2));
  assert.deepEqual(result.suspect, ['t-1']);
  assert.match(store.listLabels(db2, store.getStudy(db2, 'lead-study-2').id)[0].reason, /^unanimous_wrong:/);
});

test('import shapes: a study with rows for the same item in two conditions screens each condition separately', () => {
  const db = open(path.join(tempDir('two-cond'), 'core.db'));
  // One reviewer, one item, two conditions: only the condition where it is wrong fires.
  const rows = [
    { item: 'it-1', truth: 'control', job: 'bugfix/judgement/ordinary', model: 'candidate-a', verdict: 'approve', cost_source: 'usage_ledger' },
  ];
  store.importStudy(db, parseStudyDir(writeStudyDir('two-cond-a', { study: reviewerStudy({ name: 'cond-a', condition: { tools: 'none' } }), rows })));
  const wrong = [
    { item: 'it-1', truth: 'control', job: 'bugfix/judgement/ordinary', model: 'candidate-a', verdict: 'request_changes', cost_source: 'usage_ledger' },
  ];
  store.importStudy(db, parseStudyDir(writeStudyDir('two-cond-b', { study: reviewerStudy({ name: 'cond-b', condition: { tools: 'probe' } }), rows: wrong })));
  for (const study of store.listStudies(db)) {
    const label = store.listLabels(db, study.id)[0];
    assert.equal(label.label_quality, 'suspect', `${study.name} excludes the item`);
    assert.equal(label.reason, 'unanimous_wrong:tools=probe', 'the reason names the condition that fired');
  }
  // The screen is per (role, job, condition): two candidates that AGREE keep the item judgeable, and
  // one dissenter is enough to keep it in — only EVERY row disagreeing excludes it.
  const db2 = open(path.join(tempDir('two-cond-2'), 'core.db'));
  const mixed = parseStudyDir(writeStudyDir('two-cond-c', {
    study: reviewerStudy({ name: 'cond-c', condition: { tools: 'probe' } }),
    rows: [
      { item: 'it-1', truth: 'control', job: 'docs/none/ordinary', model: 'candidate-a', verdict: 'approve', cost_source: 'usage_ledger' },
      { item: 'it-1', truth: 'control', job: 'docs/none/ordinary', model: 'candidate-b', verdict: 'request_changes', cost_source: 'usage_ledger' },
    ],
  }));
  assert.deepEqual(store.importStudy(db2, mixed).suspect, [], 'a dissent keeps the item judgeable');

  const db3 = open(path.join(tempDir('two-cond-3'), 'core.db'));
  const agreed = parseStudyDir(writeStudyDir('two-cond-d', {
    study: reviewerStudy({ name: 'cond-d', condition: { tools: 'probe' } }),
    rows: [
      { item: 'it-1', truth: 'control', job: 'docs/none/ordinary', model: 'candidate-a', verdict: 'approve', cost_source: 'usage_ledger' },
      { item: 'it-1', truth: 'control', job: 'docs/none/ordinary', model: 'candidate-b', verdict: 'approve', cost_source: 'usage_ledger' },
    ],
  }));
  assert.deepEqual(store.importStudy(db3, agreed).suspect, [], 'everyone agreeing with the truth keeps the item');
});

test('the import is append-only per id — a study revision is a new study', () => {
  const db = open(path.join(tempDir('revision'), 'core.db'));
  const first = parseStudyDir(writeStudyDir('rev-1', { study: reviewerStudy({ name: 'rev-study', revision: 1 }) }));
  const second = parseStudyDir(writeStudyDir('rev-2', { study: reviewerStudy({ name: 'rev-study', revision: 2 }) }));
  store.importStudy(db, first);
  store.importStudy(db, second);
  const studies = store.listStudies(db);
  assert.equal(studies.length, 2, 'a revision is a distinct study row');
  assert.equal(studies[0].id === studies[1].id, false);
  assert.deepEqual(studies.map((s) => s.revision), [1, 2]);
  assert.equal(store.getStudy(db, 'rev-study').revision, 2, 'a name resolves to its latest revision');
  assert.equal(store.getStudy(db, studies[0].id).revision, 1, 'an id resolves exactly');
});

test.after(() => {
  for (const db of OPEN_DBS) {
    try {
      db.close();
    } catch {
      // expected: a handle already closed by its own test
    }
  }
  for (const dir of TEMP_ROOTS) fs.rmSync(dir, { recursive: true, force: true });
});
