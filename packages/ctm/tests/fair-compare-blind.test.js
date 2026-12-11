'use strict';

// The blind-identity, export/scrub, judge-brief/parse, gradeAll-orchestration and
// smoke-report surfaces, driven on temp dirs and a real temp git repository with a FAKE gradeHead and
// a FAKE driver. No network, no CTM, no model, no port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The git fixture spawn lives in tests/helpers/ (a shared fixture dir the tier classifier skips):
// a `git` spawn in a tests/**.test.js file is an integration signal (tools/classify-test-tier.js
// SPAWN_CALL_RE -> uses-child-process) and would put this unit-tier file over
// tools/tier-placement-lint.js. gitIn() also routes env through tools/git-test-env.js.
const { gitIn, makeRepoTracker } = require('./helpers/git-repo-fixture');
// The repository layout table: project directories are DERIVED (the OSS export moves them), never
// spelled out in a test file (tools/layout-literal-lint.js).
const { projectDirs } = require('../../../tools/lib-repo-layout');

const blind = require('../bin/lib/fair-compare/blind');
const judge = require('../bin/lib/fair-compare/judge');
const gradeRun = require('../bin/lib/fair-compare/grade-run');
const smoke = require('../bin/lib/fair-compare/smoke-report');
// The oracle-gap/behaviour classifier, the brief's exact test command, and the prepare
// refusal. The replay REPORTS (resolve rates, the all-arms-fail column) live in
// tests/fair-compare-replay.test.js, which already requires replay-report: requiring replay-report here
// pulls its whole import closure into this file, and four borderline files (machine-pool.js,
// machine-pool-rotation.js, pool-easy-flag.js, population-self-record.js) sit exactly on
// tools/test-reach-lint.js's 25 % line (1215 of 4858 test files) — one more consumer tips them over the
// ceiling, which only moves in its own ledger commit.
const grader = require('../bin/lib/fair-compare/grader');
const taskLib = require('../bin/lib/fair-compare/task');
const cmdPrepare = require('../bin/lib/fair-compare/cmd-prepare');

// The other project this repository runs tests in — found by its LAUNCHER (`tests/run-hermetic.js`),
// which task.js's own launcher table pairs with its project id; the directory comes from the layout
// table (tools/lib-repo-layout.js). Neither the id nor the directory is spelled: the OSS export moves
// every project directory, so a literal is stale in one of the two trees (tools/layout-literal-lint.js).
const HERMETIC_PROJECT = Object.keys(taskLib.TEST_LAUNCHER_BY_PROJECT_ID)
  .find((id) => taskLib.TEST_LAUNCHER_BY_PROJECT_ID[id].some((argv) => argv.endsWith('run-hermetic.js')));
const AGENT_DIR = projectDirs()[HERMETIC_PROJECT];

// A non-`claude-*` fixture model id, built from parts so no model id appears as a literal (interfaces.md
// rule: no model ids in code, tests or comments).
const FIXTURE_STRONG = ['fixture', 'model', 'one'].join('-');
const FIXTURE_ECONOMY = ['fixture', 'model', 'two'].join('-');
const SEED = 20261127;
const FORBIDDEN = ['OO', 'OL', 'DD', 'DL', FIXTURE_STRONG, FIXTURE_ECONOMY, 'fair-compare', 'Co-Authored-By'];

function tempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `fc-blind-${tag}-`));
}

function git(args, cwd) {
  return gitIn(cwd)(...args);
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.name', 'fair-compare'], dir);
  git(['config', 'user.email', 'fair-compare@invalid'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  return dir;
}

function commitAll(dir, message) {
  git(['add', '-A'], dir);
  git(['commit', '-q', '--no-gpg-sign', '-m', message], dir);
  return git(['rev-parse', 'HEAD'], dir).trim();
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function makeRecord(overrides) {
  return {
    runId: 'r1',
    taskId: 't1',
    arm: 'OO',
    seq: 1,
    leadSessionId: 'lead-1',
    head: null,
    firstDraftHead: null,
    rounds: [],
    status: 'ready',
    costUsd: { usd: 0, models: { lead: [], workers: [], reviewers: [] } },
    wallMs: 0,
    emNudges: 0,
    wouldHaveTakenOver: false,
    conditions: {},
    setupDefects: [],
    ...overrides,
  };
}

// ── Export scrubbing ───────────────────────────────────────────────────────────────────────

test('an exported diff drops commit messages, trailers and model names', () => {
  const root = tempDir('ac6a-clean');
  initRepo(root);
  writeFile(root, 'src/a.js', 'module.exports = 1;\n');
  const base = commitAll(root, 'base');
  writeFile(root, 'src/a.js', 'module.exports = 2;\n');
  const head = commitAll(
    root,
    `fix: touch ${FIXTURE_STRONG} for OO/OL/DD/DL\n\nCo-Authored-By: Someone <someone@example.invalid>\n`,
  );

  const dest = path.join(root, 'out');
  blind.exportBlindHead({ clone: root, base, head, dest, forbiddenWords: FORBIDDEN });

  const diff = fs.readFileSync(path.join(dest, 'diff.patch'), 'utf8');
  assert.match(diff, /module\.exports = 2/);
  for (const word of [FIXTURE_STRONG, 'OO', 'OL', 'DD', 'DL', 'Co-Authored-By', 'fair-compare']) {
    assert.equal(blind.findForbiddenWord(diff, [word]), null, `diff leaked ${word}`);
  }
  assert.ok(fs.existsSync(path.join(dest, 'tree', 'src', 'a.js')), 'tree extracted');
  assert.ok(!fs.existsSync(path.join(dest, 'tree', '.git')), 'no .git in the tree');
});

test('a diff whose CODE spells an arm code fails with blind_leak', () => {
  const root = tempDir('ac6a-leak');
  initRepo(root);
  writeFile(root, 'src/a.js', 'module.exports = 1;\n');
  const base = commitAll(root, 'base');
  writeFile(root, 'src/leak.js', 'const DD = 42;\nmodule.exports = DD;\n');
  const head = commitAll(root, 'add a helper');

  assert.throws(
    () => blind.exportBlindHead({ clone: root, base, head, dest: path.join(root, 'out'), forbiddenWords: FORBIDDEN }),
    error => error.code === 'blind_leak' && error.word === 'DD',
  );
});

test('onLeak:redact rewrites the forbidden token out of the diff and reports it', () => {
  const root = tempDir('ac6a-redact');
  initRepo(root);
  writeFile(root, 'src/a.js', 'module.exports = 1;\n');
  const base = commitAll(root, 'base');
  writeFile(root, 'src/leak.js', 'const DD = 42;\nmodule.exports = DD;\n');
  const head = commitAll(root, 'add a helper');

  const dest = path.join(root, 'out');
  const out = blind.exportBlindHead({ clone: root, base, head, dest, forbiddenWords: FORBIDDEN, onLeak: 'redact' });

  assert.deepEqual(out.redacted, ['DD'], 'the word actually replaced is reported');
  const diff = fs.readFileSync(path.join(dest, 'diff.patch'), 'utf8');
  assert.equal(blind.findForbiddenWord(diff, FORBIDDEN), null, 'no forbidden word survives');
  assert.match(diff, /\[redacted\]/, 'the token is replaced with the redaction marker');
  assert.ok(fs.existsSync(path.join(dest, 'tree', 'src', 'leak.js')), 'the tree is still exported');
});

// ── blind ids ─────────────────────────────────────────────────────────────────────────────────────

test('DD head and DL first draft share one blindId; ids are seed-stable and carry no arm code', () => {
  const records = [
    { taskId: 't1', arm: 'OO', status: 'ready', head: 'sha_oo', firstDraftHead: 'sha_oo', base: 'b', clone: '/c/oo' },
    { taskId: 't1', arm: 'OL', status: 'ready', head: 'sha_ol', firstDraftHead: 'sha_ol', base: 'b', clone: '/c/ol' },
    { taskId: 't1', arm: 'DD', status: 'ready', head: 'sha_h1', firstDraftHead: 'sha_h1', base: 'b', clone: '/c/dd' },
    { taskId: 't1', arm: 'DL', status: 'ready', head: 'sha_h2', firstDraftHead: 'sha_h1', base: 'b', clone: '/c/dd' },
  ];
  const { map, heads } = blind.assignBlindIds({ records, seed: SEED });
  const again = blind.assignBlindIds({ records, seed: SEED });
  const h1 = blind.blindIdFor(SEED, 't1', 'sha_h1');

  assert.deepEqual(heads.map(h => h.blindId), again.heads.map(h => h.blindId), 'seed-stable');
  assert.equal(heads.length, 4, 'four distinct heads: OO, OL, DD head (== DL first), DL final');
  // OO/OL/DD first === final: one head standing for both phases.
  assert.deepEqual(map[blind.blindIdFor(SEED, 't1', 'sha_oo')], [
    { taskId: 't1', arm: 'OO', which: 'first' },
    { taskId: 't1', arm: 'OO', which: 'final' },
  ]);
  assert.deepEqual(map[h1], [
    { taskId: 't1', arm: 'DD', which: 'first' },
    { taskId: 't1', arm: 'DD', which: 'final' },
    { taskId: 't1', arm: 'DL', which: 'first' },
  ]);
  assert.deepEqual(map[blind.blindIdFor(SEED, 't1', 'sha_h2')], [{ taskId: 't1', arm: 'DL', which: 'final' }]);
  for (const blindId of Object.keys(map)) {
    assert.match(blindId, /^h_[0-9a-f]{10}$/);
    assert.ok(!/(OO|OL|DD|DL)/.test(blindId), 'blind id never spells an arm code');
  }
});

// ── Judge report parsing ───────────────────────────────────────────────────────────────────

test('parseJudgeReport accepts a valid block and rejects a bad severity or missing claim', () => {
  const good = ['prose first', '```json', '{"defects":[{"severity":"S2","file":"lib/x.js","line":7,"claim":"missing case"}]}', '```'].join('\n');
  assert.deepEqual(judge.parseJudgeReport(good), {
    defects: [{ severity: 'S2', file: 'lib/x.js', line: 7, claim: 'missing case' }],
  });

  // The LAST fenced block wins.
  const twoBlocks = ['```json', '{"defects":[]}', '```', 'again', '```json', '{"defects":[{"severity":"S1","file":"a.js","line":null,"claim":"boom"}]}', '```'].join('\n');
  assert.equal(judge.parseJudgeReport(twoBlocks).defects[0].severity, 'S1');

  const badSeverity = '```json\n{"defects":[{"severity":"S9","file":"a.js","line":1,"claim":"x"}]}\n```';
  assert.throws(() => judge.parseJudgeReport(badSeverity), error => error.code === 'judge_report_invalid');

  const missingClaim = '```json\n{"defects":[{"severity":"S1","file":"a.js","line":1}]}\n```';
  assert.throws(() => judge.parseJudgeReport(missingClaim), error => error.code === 'judge_report_invalid');

  assert.throws(() => judge.parseJudgeReport('no fence here'), error => error.code === 'judge_report_invalid');
});

// ── openMap tamper detection ──────────────────────────────────────────────────────────────────────

test('openMap throws map_tampered after map.json is edited', () => {
  const hiddenRoot = tempDir('map');
  const map = { h_0123456789: [{ taskId: 't1', arm: 'OO', which: 'final' }] };
  blind.sealMap({ hiddenRoot, map });
  assert.deepEqual(blind.openMap({ hiddenRoot }), map);

  const file = path.join(hiddenRoot, 'blind', 'map.json');
  fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')} `);
  assert.throws(() => blind.openMap({ hiddenRoot }), error => error.code === 'map_tampered');
});

// ── One diff per judge session, never a resume ─────────────────────────────────────────────

function makeFakeDriver() {
  const calls = { create: [], delegate: [], resume: [], wait: [] };
  const reports = new Map();
  let counter = 0;
  return {
    calls,
    async createSession(opts) {
      calls.create.push(opts);
      counter += 1;
      return { ctmSessionId: `sess-${counter}` };
    },
    async setDelegatePick() {},
    async delegate(opts) {
      calls.delegate.push({ ...opts });
      counter += 1;
      const workerId = `w-${counter}`;
      const reportPath = path.join(opts.cwd, `report-${workerId}.md`);
      fs.writeFileSync(reportPath, '```json\n{"defects":[{"severity":"S2","file":"x.js","line":3,"claim":"missing case"}]}\n```\n');
      reports.set(workerId, reportPath);
      return { workerId, reportPath };
    },
    async resumeWorker(opts) {
      calls.resume.push({ ...opts });
      return { workerId: opts.workerId, reportPath: reports.get(opts.workerId) };
    },
    async waitWorker(workerId) {
      calls.wait.push({ workerId });
      return { state: 'finished', reportPath: reports.get(workerId) };
    },
  };
}

function buildGradeFixture(tag) {
  const runRoot = tempDir(`${tag}-run`);
  const hiddenRoot = tempDir(`${tag}-hidden`);
  const repo = path.join(runRoot, 'arms', 't1', 'DD', 'repo');
  initRepo(repo);
  writeFile(repo, 'src/a.js', 'module.exports = 1;\n');
  const base = commitAll(repo, 'base');
  writeFile(repo, 'src/a.js', 'module.exports = 2;\n');
  const h1 = commitAll(repo, 'first draft');
  writeFile(repo, 'src/a.js', 'module.exports = 3;\n');
  const h2 = commitAll(repo, 'final');

  writeJson(path.join(runRoot, 'run.json'), {
    runId: 'r1',
    seed: SEED,
    createdAt: '2026-11-27T00:00:00.000Z',
    models: { strong: { model: FIXTURE_STRONG, route: 'r-strong' }, economy: { model: FIXTURE_ECONOMY, route: 'r-eco' } },
    caps: { effort: 'high' },
    tasks: ['t1'],
  });
  writeJson(path.join(runRoot, 'arms', 't1', 'DD', 'record.json'), makeRecord({ taskId: 't1', arm: 'DD', head: h1, firstDraftHead: h1 }));
  writeJson(path.join(runRoot, 'arms', 't1', 'DL', 'record.json'), makeRecord({ taskId: 't1', arm: 'DL', head: h2, firstDraftHead: h1, rounds: [{ round: 1, verdict: 'approve' }] }));
  writeJson(path.join(runRoot, 'arms', 't1', 'OO', 'record.json'), makeRecord({ taskId: 't1', arm: 'OO', head: null, firstDraftHead: null, status: 'cap_hit' }));

  writeJson(path.join(hiddenRoot, 'tasks', 't1', 'task.json'), { taskId: 't1', base });
  fs.mkdirSync(path.join(hiddenRoot, 'tasks', 't1'), { recursive: true });
  fs.writeFileSync(path.join(hiddenRoot, 'tasks', 't1', 'brief.md'), 'Do the thing.\n');
  writeJson(path.join(hiddenRoot, 'tasks', 't1', 'grader', 'bundle.json'), { taskId: 't1', tests: [], files: {}, dir: '', valid: true });

  return { runRoot, hiddenRoot, repo, base, h1, h2 };
}

test('each judge gets exactly one blind dir per head and no judge is resumed', async () => {
  const fx = buildGradeFixture('ac6b');
  const driver = makeFakeDriver();
  const graded = [];
  const gradeArgs = [];
  const gradeHead = (args) => {
    graded.push(args.head);
    gradeArgs.push(args);
    return { resolved: args.head !== fx.h2, f2p: { pass: 1, fail: 0, failed: [] }, p2p: { pass: 0, fail: 0, failed: [] } };
  };
  const judges = [
    { role: 'a', parentCtmSessionId: 'parent-a' },
    { role: 'b', parentCtmSessionId: 'parent-b' },
  ];
  // The graded scratch checkout borrows `node_modules` from depsSourceRoot (grader.js prepareCloneEnv);
  // without it every hidden test file would fail to load and every head would grade unresolved.
  const depsSourceRoot = path.join(os.tmpdir(), 'fc-deps-source-fixture');
  const nodeBin = path.join(os.tmpdir(), 'fc-node-bin-fixture');

  const result = await gradeRun.gradeAll({ runRoot: fx.runRoot, hiddenRoot: fx.hiddenRoot, seed: SEED, deps: { gradeHead, driver, judges, depsSourceRoot, nodeBin } });

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(gradeArgs.length, graded.length, 'every graded head is forwarded the same args');
  for (const args of gradeArgs) {
    assert.equal(args.depsSourceRoot, depsSourceRoot, 'gradeAll forwards depsSourceRoot (the deps to borrow)');
    assert.equal(args.nodeBin, nodeBin, 'gradeAll forwards the pinned node binary');
    assert.ok(args.workDir && args.clone, 'the scratch workDir and clone still reach the grader');
  }
  const heads = Object.values(result.byBlindId);
  assert.equal(heads.length, 2, 'H1 (shared by DD/DL-first) and DL final');
  assert.deepEqual(graded.sort(), [fx.h1, fx.h2].sort(), 'graded once per distinct head');
  assert.deepEqual(result.noHead, [{ taskId: 't1', arm: 'OO', status: 'cap_hit' }]);
  assert.equal(driver.calls.delegate.length, 4, '2 judges x 2 heads');
  assert.equal(driver.calls.resume.length, 0, 'no judge is ever resumed');

  const blindDirs = new Set(heads.map(head => path.join(fx.hiddenRoot, 'blind', head.blindId)));
  for (const call of driver.calls.delegate) {
    assert.ok(blindDirs.has(call.cwd), `cwd is one blind dir: ${call.cwd}`);
    assert.ok(call.briefPath.startsWith(`${call.cwd}${path.sep}`), 'brief lives inside the blind dir');
    assert.equal(call.workerProfile, 'review');
  }
  // Within one judge parent, every head is a fresh, distinct session dir.
  for (const judgeCall of judges) {
    const dirs = driver.calls.delegate.filter(call => call.parentCtmSessionId === judgeCall.parentCtmSessionId).map(call => call.cwd);
    assert.equal(new Set(dirs).size, dirs.length, 'one diff per judge session');
  }

  for (const head of heads) {
    assert.ok(fs.existsSync(path.join(head.dir, 'diff.patch')), 'diff exported');
    assert.ok(fs.existsSync(path.join(head.dir, 'grade.json')), 'grade written');
    assert.deepEqual(Object.keys(head.judges).sort(), ['a', 'b']);
    assert.equal(head.judges.a.defects[0].severity, 'S2');
  }
});

test('a grader throw and an invalid judge report are recorded, never fatal for the other heads', async () => {
  const fx = buildGradeFixture('isolation');
  const calls = { delegate: [], resume: [] };
  const reports = new Map();
  let counter = 0;
  const driver = {
    calls,
    async createSession() {
      counter += 1;
      return { ctmSessionId: `s${counter}` };
    },
    async setDelegatePick() {},
    async delegate(opts) {
      calls.delegate.push({ ...opts });
      counter += 1;
      const workerId = `w${counter}`;
      const reportPath = path.join(opts.cwd, `report-${workerId}.md`);
      // Judge `b` returns prose with no fenced block; judge `a` returns a valid empty report.
      fs.writeFileSync(reportPath, opts.parentCtmSessionId === 'parent-b' ? 'I have no verdict for you.' : '```json\n{"defects":[]}\n```\n');
      reports.set(workerId, reportPath);
      return { workerId, reportPath };
    },
    async waitWorker(workerId) {
      return { state: 'finished', reportPath: reports.get(workerId) };
    },
    async resumeWorker(opts) {
      calls.resume.push({ ...opts });
      return { workerId: opts.workerId, reportPath: reports.get(opts.workerId) };
    },
  };
  let gradeCalls = 0;
  const gradeHead = () => {
    gradeCalls += 1;
    if (gradeCalls === 1) throw new Error('grader exploded');
    return { resolved: true, f2p: { pass: 1, fail: 0, failed: [] }, p2p: { pass: 1, fail: 0, failed: [] } };
  };
  const judges = [
    { role: 'a', parentCtmSessionId: 'parent-a' },
    { role: 'b', parentCtmSessionId: 'parent-b' },
  ];

  const result = await gradeRun.gradeAll({ runRoot: fx.runRoot, hiddenRoot: fx.hiddenRoot, seed: SEED, deps: { gradeHead, driver, judges } });

  assert.equal(result.ok, false, 'a thrown grader and an invalid report both fail the run');
  assert.ok(result.errors.some(error => error.stage === 'grade'), 'grader throw recorded');
  assert.ok(result.errors.some(error => error.code === 'judge_report_invalid'), 'invalid report recorded');
  const heads = Object.values(result.byBlindId);
  assert.equal(heads.filter(head => head.grade).length, 1, 'the second head is still graded');
  for (const head of heads) {
    assert.ok(Object.prototype.hasOwnProperty.call(head.judges, 'a'), 'judge a ran for every exported head');
    assert.ok(Object.prototype.hasOwnProperty.call(head.judges, 'b'), 'judge b ran for every exported head');
  }
  const invalid = heads.find(head => head.judges.b.invalid);
  assert.ok(invalid, 'invalid report is stored, not thrown');
  assert.deepEqual(invalid.judges.b.defects, []);
  assert.ok(fs.existsSync(path.join(invalid.dir, 'judge-b.json')), 'invalid report written to disk');
});

// ── smoke report ──────────────────────────────────────────────────────────────────────────────────

test('buildSmokeReport flags reviewFired on an OL record and computes the projection exactly', () => {
  const runRoot = tempDir('smoke-run');
  const hiddenRoot = tempDir('smoke-hidden');
  writeJson(path.join(runRoot, 'run.json'), { runId: 'r1', seed: SEED, tasks: ['t1'] });

  const h1 = 'sha_h1_deadbeef';
  const h2 = 'sha_h2_feedface';
  const records = [
    makeRecord({ taskId: 't1', arm: 'OO', head: h1, firstDraftHead: h1, costUsd: { usd: 3.5, models: { lead: [FIXTURE_STRONG], workers: [], reviewers: [] } }, wallMs: 1000 }),
    makeRecord({ taskId: 't1', arm: 'OL', head: h1, firstDraftHead: h1, rounds: [{ round: 1 }], costUsd: { usd: 2.0 }, wallMs: 2000 }),
    makeRecord({ taskId: 't1', arm: 'DD', head: h1, firstDraftHead: h1, costUsd: { usd: 0.8 }, wallMs: 3000 }),
    makeRecord({ taskId: 't1', arm: 'DL', head: h2, firstDraftHead: h1, rounds: [{ round: 1 }], costUsd: { usd: 2.25 }, wallMs: 4000 }),
  ];
  for (const record of records) writeJson(path.join(runRoot, 'arms', 't1', record.arm, 'record.json'), record);

  const { map } = blind.assignBlindIds({
    records: records.map(record => ({ taskId: record.taskId, arm: record.arm, status: record.status, head: record.head, firstDraftHead: record.firstDraftHead, base: 'b', clone: '/c' })),
    seed: SEED,
  });
  blind.sealMap({ hiddenRoot, map });

  const h1Id = blind.blindIdFor(SEED, 't1', h1);
  const h2Id = blind.blindIdFor(SEED, 't1', h2);
  writeJson(path.join(hiddenRoot, 'blind', h1Id, 'grade.json'), { resolved: true, costUsd: 0.5 });
  writeJson(path.join(hiddenRoot, 'blind', h1Id, 'judge-a.json'), { defects: [{ severity: 'S1', file: 'a.js', line: 1, claim: 'x' }, { severity: 'S3', file: 'a.js', line: 2, claim: 'minor' }], costUsd: 0.1 });
  writeJson(path.join(hiddenRoot, 'blind', h1Id, 'judge-b.json'), { defects: [{ severity: 'S2', file: 'b.js', line: 5, claim: 'y' }], costUsd: 0.1 });
  writeJson(path.join(hiddenRoot, 'blind', h2Id, 'grade.json'), { resolved: false, costUsd: 0.5 });
  writeJson(path.join(hiddenRoot, 'blind', h2Id, 'judge-a.json'), { defects: [], costUsd: 0.1 });
  writeJson(path.join(hiddenRoot, 'blind', h2Id, 'judge-b.json'), { defects: [], costUsd: 0.1 });

  const report = smoke.buildSmokeReport({ runRoot, hiddenRoot });
  const rowFor = (arm) => report.rows.find(row => row.arm === arm);

  const ol = rowFor('OL');
  assert.equal(ol.segment, 'final', 'a record without segments is one final row');
  assert.equal(ol.head, h1Id, 'the row carries the blind id, never the sha');
  assert.equal(ol.reviewFired, true);
  assert.ok(ol.setupDefects.includes('review_fired_unexpected'), 'OL rounds are a setup defect');
  assert.equal(ol.armModelsMatch, false, 'a setup defect fails the arm-models check');
  assert.equal(ol.resolved, true);
  assert.deepEqual(ol.defects, { a: { S1: 1, S2: 0 }, b: { S1: 0, S2: 1 } }, 'S3 is not counted');

  const oo = rowFor('OO');
  assert.equal(oo.segment, 'final');
  assert.equal(oo.reviewFired, false);
  assert.deepEqual(oo.setupDefects, []);
  assert.equal(oo.armModelsMatch, true);
  assert.equal(oo.resolved, true);
  assert.equal(oo.tookOver, false);

  const dl = rowFor('DL');
  assert.equal(dl.segment, 'final', 'an older-shape DL record with no segments is one final row');
  assert.equal(dl.reviewFired, true);
  assert.deepEqual(dl.setupDefects, [], 'DL rounds are expected');
  assert.equal(dl.resolved, false, 'DL head is H2');
  assert.equal(dl.costUsd, 2.25, 'the final row carries the record cost');

  // One row per (task, arm): rows are not duplicated for a non-segmented record.
  assert.equal(report.rows.length, 4);

  // mean(DD) is NOT part of the per-task sum. DD is the DL lane's first-draft window
  // and DL's last segment is cumulative from lane start, so DL already contains DD's 0.8 — adding it
  // again bills the same first draft twice. It stays reported in `armMeans` for comparison.
  const expectedPerTask = 3.5 + 2.0 + 2.25 + 4 * ((0.5 + 0.1 + 0.1 + 0.5 + 0.1 + 0.1) / 2);
  assert.equal(report.projection.armMeans.DD, 0.8, "DD's mean is still reported (comparison only)");
  assert.equal(report.projection.sumArmMeans, 3.5 + 2.0 + 2.25, 'sumArmMeans excludes mean(DD)');
  assert.equal(report.projection.perTask, expectedPerTask);
  assert.equal(report.projection.sample12, 12 * expectedPerTask);
  assert.equal(report.projection.full90, 90 * expectedPerTask);

  assert.ok(fs.existsSync(path.join(hiddenRoot, 'report', 'smoke.json')), 'smoke.json written');
  const md = fs.readFileSync(path.join(hiddenRoot, 'report', 'smoke.md'), 'utf8');
  assert.ok(!md.includes(os.homedir()), 'no home path in the markdown');
  assert.match(md, /fair-compare smoke report/);
});

// ── Resolved both WITH and WITHOUT the landed-fix-choice (pinned) tests ──────────────────

test('resolvedWithoutPinned drops pinned-choice failures but keeps a real one', () => {
  const runRoot = tempDir('pin-run');
  const hiddenRoot = tempDir('pin-hidden');
  const pinnedName = 'T3: no mtime leak outside a git repo, and collectGitDates never throws';
  const records = [
    // docs-index: its ONLY failure is a pinned landed-fix-interface test -> resolved false, no-pinned true.
    makeRecord({ taskId: 'docs-index-determinism', arm: 'OO', head: 'sha_docs', firstDraftHead: 'sha_docs' }),
    // h3: its failure is a real recall regression (nothing pinned) -> both false.
    makeRecord({ taskId: 'h3-port-regex', arm: 'OL', head: 'sha_h3', firstDraftHead: 'sha_h3', rounds: [{ round: 1 }] }),
  ];
  writeSmokeRun(runRoot, records);
  sealRunMap(hiddenRoot, records);

  const docsId = blind.blindIdFor(SEED, 'docs-index-determinism', 'sha_docs');
  const h3Id = blind.blindIdFor(SEED, 'h3-port-regex', 'sha_h3');
  writeJson(path.join(hiddenRoot, 'blind', docsId, 'grade.json'), {
    resolved: false,
    f2p: { pass: [], fail: [], failed: [pinnedName] },
    p2p: { pass: [], fail: [], failed: [] },
    costUsd: 0.5,
  });
  writeJson(path.join(hiddenRoot, 'blind', h3Id, 'grade.json'), {
    resolved: false,
    f2p: { pass: [], fail: [], failed: ['the CLI baselines the real port file only'] },
    p2p: { pass: [], fail: [], failed: [] },
    costUsd: 0.5,
  });

  // No run-level pinned-choices.json: the report-side catalogue (which pins the docs-index test) is used.
  const report = smoke.buildSmokeReport({ runRoot, hiddenRoot });
  const rowFor = (taskId) => report.rows.find(row => row.taskId === taskId);

  assert.equal(report.pinnedChoices.source, 'catalogue', 'no run file -> report-side catalogue');
  const docs = rowFor('docs-index-determinism');
  assert.equal(docs.resolved, false, 'the pinned failure still makes resolved false');
  assert.equal(docs.resolvedWithoutPinned, true, 'with the pinned test withheld the arm is resolved');
  const h3 = rowFor('h3-port-regex');
  assert.equal(h3.resolved, false);
  assert.equal(h3.resolvedWithoutPinned, false, 'an UNPINNED failure keeps it unresolved');

  assert.equal(report.totals.byArm.OO.resolved, 0, 'resolved counts the pinned failure');
  assert.equal(report.totals.byArm.OO.resolvedWithoutPinned, 1, 'no-pinned hides the pinned failure only');
  assert.equal(report.totals.byArm.OL.resolvedWithoutPinned, 0, 'a real failure survives the exclusion');

  const md = fs.readFileSync(path.join(hiddenRoot, 'report', 'smoke.md'), 'utf8');
  assert.match(md, /resolved \(no pinned\)/, 'the markdown carries the both-ways column');
});

test('a run-level pinned-choices.json overrides the report-side catalogue', () => {
  const runRoot = tempDir('pin-run2');
  const hiddenRoot = tempDir('pin-hidden2');
  const customName = 'T9: a synthetic pinned interface choice';
  const record = makeRecord({ taskId: 'custom-task', arm: 'DD', head: 'sha_custom', firstDraftHead: 'sha_custom' });
  writeSmokeRun(runRoot, [record]);
  sealRunMap(hiddenRoot, [record]);
  writeJson(path.join(hiddenRoot, 'blind', blind.blindIdFor(SEED, 'custom-task', 'sha_custom'), 'grade.json'), {
    resolved: false,
    f2p: { pass: [], fail: [], failed: [customName] },
    p2p: { pass: [], fail: [], failed: [] },
    costUsd: 0.5,
  });
  writeJson(path.join(hiddenRoot, 'pinned-choices.json'), {
    runId: 'r1',
    tasks: { 'custom-task': { tests: [{ file: 'tests/custom.test.js', name: customName, why: 'landed-fix interface choice' }] } },
  });

  const report = smoke.buildSmokeReport({ runRoot, hiddenRoot });
  assert.equal(report.pinnedChoices.source, 'run', 'the run-level file wins');
  const row = report.rows.find(r => r.taskId === 'custom-task');
  assert.equal(row.resolved, false);
  assert.equal(row.resolvedWithoutPinned, true, 'the run file pins this test');
});

test('a grade without per-test detail is n/a, never a guess', () => {
  const runRoot = tempDir('pin-run3');
  const hiddenRoot = tempDir('pin-hidden3');
  const record = makeRecord({ taskId: 'docs-index-determinism', arm: 'OO', head: 'sha_note', firstDraftHead: 'sha_note' });
  writeSmokeRun(runRoot, [record]);
  sealRunMap(hiddenRoot, [record]);
  // A legacy grade.json with no f2p/p2p detail: resolvedWithoutPinned is unmeasurable -> null.
  writeJson(path.join(hiddenRoot, 'blind', blind.blindIdFor(SEED, 'docs-index-determinism', 'sha_note'), 'grade.json'), { resolved: true, costUsd: 0.5 });

  const report = smoke.buildSmokeReport({ runRoot, hiddenRoot });
  const row = report.rows.find(r => r.taskId === 'docs-index-determinism');
  assert.equal(row.resolvedWithoutPinned, null, 'no per-test detail -> null');
  assert.equal(report.totals.byArm.OO.resolvedWithoutPinnedN, 0, 'an unmeasurable row is excluded from both counts');
});

// ── DL segments (each stage its own row) ─────────────────────────────────────────────────────

/** The subset assignBlindIds reads off a record (base/clone stand in for a real grader's inputs). */
function blindInput(record) {
  return {
    taskId: record.taskId,
    arm: record.arm,
    status: record.status,
    head: record.head,
    firstDraftHead: record.firstDraftHead,
    segments: record.segments,
    base: 'base',
    clone: `/clone/${record.arm}`,
  };
}

function writeSmokeRun(runRoot, records) {
  writeJson(path.join(runRoot, 'run.json'), { runId: 'r1', seed: SEED, tasks: [...new Set(records.map(record => record.taskId))] });
  for (const record of records) writeJson(path.join(runRoot, 'arms', record.taskId, record.arm, 'record.json'), record);
}

function sealRunMap(hiddenRoot, records) {
  const { map, heads } = blind.assignBlindIds({ records: records.map(blindInput), seed: SEED });
  blind.sealMap({ hiddenRoot, map });
  return { map, heads };
}

function writeBlindOutput(hiddenRoot, blindId, { resolved, defects = [], gradeCost = 0, judgeCost = 0 }) {
  writeJson(path.join(hiddenRoot, 'blind', blindId, 'grade.json'), { resolved, costUsd: gradeCost });
  writeJson(path.join(hiddenRoot, 'blind', blindId, 'judge-a.json'), { defects, costUsd: judgeCost });
}

function sortedWhichByArm(entries) {
  return [...entries].map(entry => `${entry.arm}:${entry.which}`).sort();
}

test('a DL record with three segments yields three blind heads (the first shared with DD), each graded once', () => {
  const hDd = 'sha_dd_head';
  const hReview = 'sha_post_review';
  const hTakeover = 'sha_post_takeover';
  const dlSegments = [
    { label: 'deepseek_first_draft', head: hDd, costWindow: { since: '2026-11-27T00:00:00.000Z', until: '2026-11-27T00:10:00.000Z' }, costUsd: { usd: 0.4, models: { lead: [FIXTURE_ECONOMY], workers: [FIXTURE_ECONOMY], reviewers: [] } }, purity: { pure: true, violations: [] } },
    { label: 'post_review', head: hReview, costWindow: { since: '2026-11-27T00:10:00.000Z', until: '2026-11-27T00:20:00.000Z' }, costUsd: { usd: 0.3, models: { lead: [FIXTURE_ECONOMY], workers: [], reviewers: [FIXTURE_STRONG] } }, purity: { pure: true, violations: [] } },
    { label: 'post_takeover', head: hTakeover, costWindow: { since: '2026-11-27T00:20:00.000Z', until: '2026-11-27T00:35:00.000Z' }, costUsd: { usd: 0.7, models: { lead: [FIXTURE_STRONG], workers: [], reviewers: [] } }, purity: { pure: true, violations: [] } },
  ];
  const records = [
    makeRecord({ taskId: 't1', arm: 'OO', head: 'sha_oo', firstDraftHead: 'sha_oo', costUsd: { usd: 1.0 } }),
    makeRecord({ taskId: 't1', arm: 'OL', head: 'sha_ol', firstDraftHead: 'sha_ol', costUsd: { usd: 1.1 } }),
    makeRecord({ taskId: 't1', arm: 'DD', head: hDd, firstDraftHead: hDd, costUsd: { usd: 0.4 } }),
    makeRecord({
      taskId: 't1',
      arm: 'DL',
      head: hTakeover,
      firstDraftHead: hDd,
      segments: dlSegments,
      tookOver: true,
      takeoverTrigger: 'two_consecutive_request_changes',
      rounds: [{ round: 1, verdict: 'request-changes' }],
      costUsd: { usd: 1.4 },
    }),
  ];
  const runRoot = tempDir('seg-run');
  const hiddenRoot = tempDir('seg-hidden');
  writeSmokeRun(runRoot, records);

  const { map, heads } = sealRunMap(hiddenRoot, records);

  const hDdId = blind.blindIdFor(SEED, 't1', hDd);
  const hReviewId = blind.blindIdFor(SEED, 't1', hReview);
  const hTakeoverId = blind.blindIdFor(SEED, 't1', hTakeover);

  // Three distinct heads for DL; the first draft head is DD's head (one shared blind id).
  assert.equal(new Set([hDdId, hReviewId, hTakeoverId]).size, 3);
  assert.equal(heads.length, 5, 'OO, OL, DD head, DL post_review, DL post_takeover');
  assert.deepEqual(
    sortedWhichByArm(map[hDdId]),
    ['DD:final', 'DD:first', 'DL:deepseek_first_draft', 'DL:first'],
    'DD head and DL first draft share one blind id',
  );
  assert.deepEqual(sortedWhichByArm(map[hReviewId]), ['DL:post_review']);
  assert.deepEqual(
    sortedWhichByArm(map[hTakeoverId]),
    ['DL:final', 'DL:post_takeover'],
    'DL final head and post_takeover share one blind id',
  );

  for (const blindId of Object.keys(map)) {
    assert.match(blindId, /^h_[0-9a-f]{10}$/);
    assert.ok(!blindId.includes('sha_'), 'the map never carries a raw sha');
  }

  writeBlindOutput(hiddenRoot, blind.blindIdFor(SEED, 't1', 'sha_oo'), { resolved: true });
  writeBlindOutput(hiddenRoot, blind.blindIdFor(SEED, 't1', 'sha_ol'), { resolved: true });
  writeBlindOutput(hiddenRoot, hDdId, { resolved: true, defects: [{ severity: 'S1', file: 'a.js', line: 1, claim: 'x' }], gradeCost: 0.2, judgeCost: 0.1 });
  writeBlindOutput(hiddenRoot, hReviewId, { resolved: false, defects: [{ severity: 'S2', file: 'b.js', line: 2, claim: 'y' }], gradeCost: 0.2, judgeCost: 0.1 });
  writeBlindOutput(hiddenRoot, hTakeoverId, { resolved: true, gradeCost: 0.2, judgeCost: 0.1 });

  const report = smoke.buildSmokeReport({ runRoot, hiddenRoot });
  const dlRows = report.rows.filter(row => row.arm === 'DL');

  assert.deepEqual(dlRows.map(row => row.segment), ['deepseek_first_draft', 'post_review', 'post_takeover'], 'one row per DL stage, in order');
  assert.deepEqual(dlRows.map(row => row.costUsd), [0.4, 0.3, 0.7], 'each row carries its own segment cost');
  assert.deepEqual(dlRows.map(row => row.head), [hDdId, hReviewId, hTakeoverId], 'each row carries only a blind id');
  assert.deepEqual(dlRows.map(row => row.resolved), [true, false, true]);
  assert.deepEqual(dlRows.map(row => row.tookOver), [true, true, true]);
  assert.deepEqual(dlRows.map(row => row.wallMs), [600000, 600000, 900000], 'wall ms from each segment cost window');
  assert.deepEqual(dlRows[0].modelsObserved, { lead: [FIXTURE_ECONOMY], workers: [FIXTURE_ECONOMY], reviewers: [] });
  assert.deepEqual(dlRows[1].defects, { a: { S1: 0, S2: 1 } });
  assert.ok(dlRows.every(row => row.armModelsMatch === true), 'segment purity drives armModelsMatch');
  assert.ok(dlRows.every(row => !row.setupDefects.includes('dd_dl_first_draft_mismatch')), 'matching first draft is not a defect');

  // OO/OL/DD stay one final row each.
  for (const arm of ['OO', 'OL', 'DD']) {
    const armRows = report.rows.filter(row => row.arm === arm);
    assert.equal(armRows.length, 1, `${arm} has a single row`);
    assert.equal(armRows[0].segment, 'final');
  }
  assert.equal(report.rows.length, 6, '3 non-DL rows + 3 DL segment rows');

  // The projection charges DL its LAST segment (post_takeover), not the sum of its segments.
  assert.equal(report.projection.armMeans.DL, 0.7);
  assert.equal(report.projection.formula.includes('LAST segment'), true, 'the report states the DL cost formula');

  const md = fs.readFileSync(path.join(hiddenRoot, 'report', 'smoke.md'), 'utf8');
  assert.match(md, /\| t1 \| DL \| post_takeover \|/);
  assert.ok(md.includes('## Setup defects'), 'a Setup defects section is rendered');
});

test('an older-shape DL record without segments still yields a single final row', () => {
  const h1 = 'sha_old_h1';
  const h2 = 'sha_old_h2';
  const records = [
    makeRecord({ taskId: 't1', arm: 'DD', head: h1, firstDraftHead: h1, costUsd: { usd: 0.5 } }),
    makeRecord({ taskId: 't1', arm: 'DL', head: h2, firstDraftHead: h1, rounds: [{ round: 1, verdict: 'approve' }], costUsd: { usd: 2.25 } }),
  ];
  const runRoot = tempDir('old-run');
  const hiddenRoot = tempDir('old-hidden');
  writeSmokeRun(runRoot, records);
  sealRunMap(hiddenRoot, records);

  const dlId = blind.blindIdFor(SEED, 't1', h2);
  writeBlindOutput(hiddenRoot, dlId, { resolved: false });

  const report = smoke.buildSmokeReport({ runRoot, hiddenRoot });
  const dlRows = report.rows.filter(row => row.arm === 'DL');
  assert.equal(dlRows.length, 1, 'no segments means exactly one row');
  assert.equal(dlRows[0].segment, 'final');
  assert.equal(dlRows[0].head, dlId);
  assert.equal(dlRows[0].costUsd, 2.25, 'the final row carries the whole-record cost');
  assert.equal(dlRows[0].reviewFired, true);
  assert.deepEqual(dlRows[0].setupDefects, []);
});

test('dd_dl_first_draft_mismatch fires when DL first draft differs from the DD head', () => {
  const hDd = 'sha_dd_head';
  const hOther = 'sha_not_dd';
  const records = [
    makeRecord({ taskId: 't1', arm: 'DD', head: hDd, firstDraftHead: hDd, costUsd: { usd: 0.5 } }),
    makeRecord({
      taskId: 't1',
      arm: 'DL',
      head: 'sha_final',
      firstDraftHead: hOther,
      segments: [
        { label: 'deepseek_first_draft', head: hOther, costUsd: { usd: 0.4 }, purity: { pure: true, violations: [] } },
        { label: 'post_review', head: 'sha_final', costUsd: { usd: 0.2 }, purity: { pure: true, violations: [] } },
      ],
      rounds: [{ round: 1, verdict: 'approve' }],
      costUsd: { usd: 0.6 },
    }),
  ];
  const runRoot = tempDir('mismatch-run');
  const hiddenRoot = tempDir('mismatch-hidden');
  writeSmokeRun(runRoot, records);
  sealRunMap(hiddenRoot, records);

  const report = smoke.buildSmokeReport({ runRoot, hiddenRoot });
  const dlRows = report.rows.filter(row => row.arm === 'DL');
  assert.equal(dlRows.length, 2);
  assert.ok(
    dlRows.every(row => row.setupDefects.includes('dd_dl_first_draft_mismatch')),
    'a DL first draft that is not the DD head is a setup defect',
  );
  assert.ok(
    report.rows.filter(row => row.arm !== 'DL').every(row => !row.setupDefects.includes('dd_dl_first_draft_mismatch')),
    'the defect is attributed to DL only',
  );
  const md = fs.readFileSync(path.join(hiddenRoot, 'report', 'smoke.md'), 'utf8');
  assert.match(md, /dd_dl_first_draft_mismatch/);
});

/* ------------------------------------------------------------------ *
 * An `invalid` record is an INFRA defect, never a headless arm outcome
 * ------------------------------------------------------------------ */

test('gradeAll lists an `invalid` record under defects[] — no blind id, no no_head entry', async () => {
  const fx = buildGradeFixture('ac4d');
  // The OL arm's lane was parked on a vendor dialog for DIALOG_DEFECT_MS: the runner ended it with the
  // typed verdict and wrote `invalid/dialog_blocked` — NOT a `no_head`/"nudge_exhausted",
  // which replay-v34 graded as a real (all-fail) arm outcome.
  writeJson(path.join(fx.runRoot, 'arms', 't1', 'OL', 'record.json'), makeRecord({
    taskId: 't1', arm: 'OL', head: null, firstDraftHead: null, status: 'invalid',
    reason: 'dialog_blocked', setupDefects: ['dialog_blocked:folder_trust'],
    dialog: { id: 'dlg-1', kind: 'folder_trust', excerpt: 'Trust this folder?' },
  }));
  const gradeHead = () => ({ resolved: true, f2p: { pass: 1, fail: 0, failed: [] }, p2p: { pass: 0, fail: 0, failed: [] } });

  const result = await gradeRun.gradeAll({
    runRoot: fx.runRoot, hiddenRoot: fx.hiddenRoot, seed: SEED,
    // `git` is left to gradeRun's default git runner (`git(args, {cwd})`) — the local test helper above
    // takes `(args, cwd)`, so passing it here would hand the exporter the wrong options shape.
    deps: { gradeHead, driver: makeFakeDriver(), judges: [] },
  });

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.defects, [{
    taskId: 't1', arm: 'OL', status: 'invalid', reason: 'dialog_blocked',
    setupDefects: ['dialog_blocked:folder_trust'],
  }], 'the invalid record is an INFRA defect');
  assert.deepEqual(result.noHead, [{ taskId: 't1', arm: 'OO', status: 'cap_hit' }],
    'a headless arm keeps its no_head entry; an invalid one is NOT one');
  assert.equal(Object.keys(result.byBlindId).length, 2, 'only the two real heads are graded');
  const arms = Object.values(result.map).flat().map((entry) => entry.arm);
  assert.ok(!arms.includes('OL'), 'no blind id is ever assigned to an invalid record');

  // The smoke report: the blocked arm is an `infra defect — rerun` line and contributes to NO denominator.
  const report = smoke.buildSmokeReport({ runRoot: fx.runRoot, hiddenRoot: fx.hiddenRoot });
  assert.equal(report.rows.some((row) => row.arm === 'OL'), false, 'no per-arm row for a blocked lane');
  assert.equal(report.totals.byArm.OL.n, 0, 'excluded from the per-arm denominator');
  assert.equal(report.totals.byArm.OL.resolveRate, 0);
  assert.deepEqual(report.defects, result.defects, 'the report carries the same defect list');
  const md = fs.readFileSync(path.join(fx.hiddenRoot, 'report', 'smoke.md'), 'utf8');
  assert.match(md, /infra defect — rerun: t1\/OL dialog_blocked:folder_trust/);
  assert.doesNotMatch(md, /\| t1 \| OL \|/, 'a blocked arm has NO table row to read armModelsMatch from');
});

test('the arm-models column reads no for a defective row and yes only for a clean one', () => {
  const base = {
    taskId: 't1', segment: 'final', head: 'sha', resolved: true, resolvedWithoutPinned: null,
    reviewFired: false, tookOver: false, defects: {}, costUsd: 0, wallMs: 0, setupDefects: [],
  };
  const rows = [
    { ...base, arm: 'OL', armModelsMatch: false, setupDefects: ['dialog_blocked:folder_trust'] },
    { ...base, arm: 'OO', armModelsMatch: true },
  ];
  const zero = {
    n: 0, meanCostUsd: 0, resolved: 0, resolveRate: 0, resolvedWithoutPinned: 0,
    resolvedWithoutPinnedN: 0, meanWallMs: 0, reviewFired: 0,
  };
  const md = smoke.renderMarkdown({
    runId: 'r1',
    rows,
    totals: { byArm: { OO: zero, OL: zero, DD: zero, DL: zero }, tasks: 1, rows: rows.length },
    projection: { formula: 'x', sumArmMeans: 0, headsPerTask: 1, meanGradingCostPerHead: 0, perTask: 0, sample12: 0, full90: 0 },
    pinnedChoices: null,
    defects: [],
  });
  const rowLines = md.split('\n').filter((line) => line.startsWith('| t1 |'));
  assert.match(rowLines[0], /\| OL \| final \|.*\| no \|$/, 'a row carrying a defect never reads arm models match: yes');
  assert.match(rowLines[1], /\| OO \| final \|.*\| yes \|$/, 'a clean row still reads yes');
});

/* ------------------------------------------------------------------ *
 * Benchmark oracle gaps — the assertion text, its class, the
 * three resolve rates, the prepare-time brief refusal and the exact
 * test command. Inline TAP fixtures and tiny temp git repos only.
 * ------------------------------------------------------------------ */

// A real `node --test --test-reporter=tap` block for a failing assert.strictEqual (captured from
// node v25.2.1; the golden shape is the diagnostics keys under the point's `---`/`...` block).
const TAP_STRICT_FIXTURE = [
  'TAP version 13',
  '# Subtest: greeter',
  '    # Subtest: greets with the hidden exact message',
  '    not ok 1 - greets with the hidden exact message',
  '      ---',
  '      duration_ms: 1.7',
  "      type: 'test'",
  "      failureType: 'testCodeFailure'",
  '      error: |-',
  '        Expected values to be strictly equal:',
  '        + actual - expected',
  '        ',
  "        + 'hello world'",
  "        - 'HELLO WORLD'",
  '        ',
  "      code: 'ERR_ASSERTION'",
  "      name: 'AssertionError'",
  '      expected: |-',
  '        HELLO WORLD',
  "      actual: 'hello world'",
  "      operator: 'strictEqual'",
  '      stack: |-',
  '        at TestContext.<anonymous> (/repo/tests/greet.test.js:3:10)',
  '      ...',
  '    1..1',
  'not ok 1 - greeter',
  '  ---',
  '  duration_ms: 3',
  "  operator: '=='",
  '  ...',
  '1..1',
  '',
].join('\n');

// No input carries the hidden literal: not the task text, not the brief, not the done criteria.
const EMPTY_INPUTS = { taskText: 'make the greeter greet politely', brief: '- do the thing', doneCriteria: ['It greets.'] };

test('parseTap keeps a failing strictEqual assertion text, and its literal classifies both ways', () => {
  const points = grader.parseTap(TAP_STRICT_FIXTURE);
  const point = points.find((p) => p.name === 'greeter > greets with the hidden exact message');
  assert.ok(point, 'the nested point keeps its indent-ancestor name');
  assert.equal(point.ok, false);
  assert.equal(point.diagnostics.operator, 'strictEqual');
  assert.equal(point.diagnostics.expected, 'HELLO WORLD', 'the |- block is decoded, its trailing newline stripped');
  assert.equal(point.diagnostics.actual, 'hello world');
  assert.match(point.diagnostics.error, /Expected values to be strictly equal/);
  assert.equal(grader.literalForFailure(point.diagnostics), 'HELLO WORLD');

  // Absent from every input AND absent from the base repo -> the assertion pins a hidden literal.
  assert.equal(
    grader.classifyFailure({ diagnostics: point.diagnostics, inputs: EMPTY_INPUTS, grepBase: () => false }),
    grader.ORACLE_GAP_CANDIDATE,
  );
  // The same literal present in ONE input class is behaviour...
  for (const inputs of [
    { ...EMPTY_INPUTS, taskText: 'print HELLO WORLD exactly' },
    { ...EMPTY_INPUTS, brief: 'the message is HELLO WORLD' },
    { ...EMPTY_INPUTS, doneCriteria: ['It prints HELLO WORLD'] },
  ]) {
    assert.equal(grader.classifyFailure({ diagnostics: point.diagnostics, inputs, grepBase: () => false }), grader.BEHAVIOUR);
  }
  // ...and so is one present in the base repo.
  assert.equal(
    grader.classifyFailure({ diagnostics: point.diagnostics, inputs: EMPTY_INPUTS, grepBase: () => true }),
    grader.BEHAVIOUR,
  );
  // A non-string comparison (the parent point's `==`) is never an oracle-gap candidate.
  const parent = points.find((p) => p.name === 'greeter');
  assert.equal(grader.literalForFailure(parent.diagnostics), null);
  assert.equal(
    grader.classifyFailure({ diagnostics: parent.diagnostics, inputs: EMPTY_INPUTS, grepBase: () => false }),
    grader.BEHAVIOUR,
  );
  // No diagnostics at all (a load error) is behaviour, never a candidate.
  assert.equal(grader.classifyFailure({ diagnostics: null, inputs: EMPTY_INPUTS, grepBase: () => false }), grader.BEHAVIOUR);
});

test('a diagnostics block over the 2 KB cap is trimmed to fit', () => {
  const huge = 'A'.repeat(9000);
  const tap = ['not ok 1 - big', '  ---', "  operator: 'strictEqual'", '  error: |-', `    ${huge}`, '  ...', ''].join('\n');
  const point = grader.parseTap(tap)[0];
  const size = Buffer.byteLength(JSON.stringify(point.diagnostics), 'utf8');
  assert.ok(size <= grader.DIAGNOSTICS_MAX_BYTES, `capped at ${grader.DIAGNOSTICS_MAX_BYTES} bytes, got ${size}`);
  assert.ok(point.diagnostics.error.length > 100, 'the trim keeps a usable error message');
});

test('the base-commit grep is `git grep -F` in a real repo (absent -> candidate, present -> behaviour)', () => {
  const tracker = makeRepoTracker();
  try {
    const repo = tracker.make();
    fs.writeFileSync(path.join(repo.dir, 'msg.js'), "module.exports = 'HELLO WORLD';\n");
    repo.git('add', 'msg.js');
    repo.git('commit', '-q', '-m', 'add the message');
    const baseCommit = repo.git('rev-parse', 'HEAD').trim();

    // The production `execFile` shape, but routed through the tests/helpers fixture (a spawn in this
    // file would be an integration signal). It throws on a non-zero git exit, exactly like execFile.
    const grepRunner = (command, args, options = {}) => gitIn(options.cwd || repo.dir)(...args);
    const grepBase = grader.baseRepoTester({ repoRoot: repo.dir, baseCommit, execFile: grepRunner });

    assert.equal(grepBase('HELLO WORLD'), true, 'the literal is in the repo at the base commit');
    assert.equal(grepBase('GOODBYE MOON'), false, "git's exit 1 (no match) is a definite absence");
    assert.equal(grepBase('HELLO WORLD'), true, 'and it is not a one-shot');
    // A revision that does not exist cannot be checked -> reported PRESENT (never a false candidate).
    const badRev = grader.baseRepoTester({ repoRoot: repo.dir, baseCommit: '0'.repeat(40), execFile: grepRunner });
    assert.equal(badRev('HELLO WORLD'), true, 'an uncheckable grep never calls a literal absent');

    const point = grader.parseTap(TAP_STRICT_FIXTURE).find((p) => p.name.endsWith('greets with the hidden exact message'));
    assert.equal(
      grader.classifyFailure({ diagnostics: point.diagnostics, inputs: EMPTY_INPUTS, grepBase }),
      grader.BEHAVIOUR,
      'the same literal IS in the base repo -> behaviour, not an oracle gap',
    );
    assert.equal(
      grader.classifyFailure({ diagnostics: { ...point.diagnostics, expected: 'A LITERAL NOWHERE ELSE' }, inputs: EMPTY_INPUTS, grepBase }),
      grader.ORACLE_GAP_CANDIDATE,
      'a literal nowhere in the repo and in no input -> oracle_gap_candidate',
    );
  } finally {
    tracker.cleanup();
  }
});

test('renderArmBrief names a per-project command, the declared one, or keeps the old line', () => {
  const THE_LINE_RE = /^- Run the relevant tests before you finish\.$/m;
  // Project directories come from the layout table, never from a spelled name: the OSS export moves
  // them (and the brand rename re-spells one), so a literal here would go stale in the destination.
  const dirs = projectDirs();

  // One project: that project's launcher, run from the project directory (the repo root has no bin/).
  const ctm = [`${dirs.ctm}/tests/fair-compare-blind.test.js`, `${dirs.ctm}/tests/fair-compare-takeover.test.js`];
  const brief = taskLib.renderArmBrief({ scopeMd: 'Do the thing.', doneCriteria: ['It works.'], visibleTestFiles: ctm });
  assert.ok(
    brief.includes(`- Run the relevant tests before you finish: \`(cd ${dirs.ctm} && node bin/run-test-suite.js tests/fair-compare-blind.test.js tests/fair-compare-takeover.test.js)\`.`),
    'the CTM launcher runs from the project directory',
  );

  // Two projects: one command per project, joined with &&, in the project order of the file list.
  const both = [`${dirs.ctm}/tests/a.test.js`, `${AGENT_DIR}/tests/b.test.js`];
  assert.equal(
    taskLib.taskTestCommand({ visibleTestFiles: both }),
    `(cd ${dirs.ctm} && node bin/run-test-suite.js tests/a.test.js) && (cd ${AGENT_DIR} && node tests/run-hermetic.js tests/b.test.js)`,
  );
  // The hermetic-runner project alone uses the form its own CLAUDE.md documents for one test file.
  assert.equal(taskLib.taskTestCommand({ visibleTestFiles: [`${AGENT_DIR}/tests/b.test.js`] }), `(cd ${AGENT_DIR} && node tests/run-hermetic.js tests/b.test.js)`);

  // A declared command wins over any derived one.
  const declared = taskLib.renderArmBrief({ scopeMd: 's', doneCriteria: [], visibleTestFiles: ctm, testCommand: 'npm test -- --filter x' });
  assert.match(declared, /`npm test -- --filter x`/, 'a declared command wins over the derived one');
  assert.equal(taskLib.taskTestCommand({ visibleTestFiles: ctm, testCommand: '  make check  ' }), 'make check');

  // No visible test files -> the old line is kept.
  const none = taskLib.renderArmBrief({ scopeMd: 's', doneCriteria: [], visibleTestFiles: [] });
  assert.match(none, THE_LINE_RE, 'no visible test files -> the old line is kept');
  // A file in a project this tree carries no launcher for (the shared package) falls back to the generic
  // line rather than naming a command that cannot run every test the task has.
  assert.equal(taskLib.taskTestCommand({ visibleTestFiles: [`${dirs['shared-storage']}/x.test.js`] }), null);
  assert.equal(taskLib.taskTestCommand({ visibleTestFiles: [`${dirs.ctm}/tests/a.test.js`, `${dirs['shared-storage']}/x.test.js`] }), null);
  // `testFiles` (the gold commit's list, i.e. the hidden grader's own inputs) is never named.
  assert.match(taskLib.renderArmBrief({ scopeMd: 's', doneCriteria: [], testFiles: ctm }), THE_LINE_RE);

  assert.equal(taskLib.taskTestCommand({ visibleTestFiles: [] }), null);
  assert.equal(taskLib.taskTestCommand({}), null);
});

test('resolveTask names only the test files that exist at the base commit', () => {
  const slug = 'wp7-s14-mixed';
  const ctmDir = projectDirs().ctm;
  const tracker = makeRepoTracker();
  try {
    const dir = tracker.make().dir;
    // At base: one test file (and a src file). The arm's clone holds exactly this much.
    writeFile(dir, `${ctmDir}/tests/existing.test.js`, "require('node:test');\n");
    writeFile(dir, `${ctmDir}/src/app.js`, 'module.exports = 1;\n');
    const base = commitAll(dir, 'base');
    // The lane edits the existing test file and ADDS one the base does not have.
    git(['checkout', '-q', '-b', 'lane'], dir);
    writeFile(dir, `${ctmDir}/tests/existing.test.js`, "require('node:test');\n// gold edits it\n");
    writeFile(dir, `${ctmDir}/tests/gold-addition.test.js`, "require('node:test');\n");
    writeFile(dir, `${ctmDir}/src/app.js`, 'module.exports = 2;\n');
    const laneTip = commitAll(dir, 'lane');
    git(['checkout', '-q', 'main'], dir);
    writeFile(dir, 'README.md', 'main\n');
    commitAll(dir, 'main moves on');
    git(['merge', '-q', '--no-ff', '-m', `land(${slug}-1) the lane`, 'lane'], dir);

    const coreDbPath = path.join(dir, 'core.db');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(coreDbPath);
    db.exec('CREATE TABLE program_lanes (slug TEXT PRIMARY KEY, lane_class TEXT, scope_md TEXT, done_criteria_json TEXT)');
    db.prepare('INSERT INTO program_lanes (slug, lane_class, scope_md, done_criteria_json) VALUES (?, ?, ?, ?)')
      .run(slug, 'T3', '# Scope\n\nMake the app work.\n', JSON.stringify([{ text: 'It works.' }]));
    db.close();

    const gitSeam = (args, opts = {}) => gitIn(opts.cwd || dir)(...args);
    const task = taskLib.resolveTask({ repoRoot: dir, slug, coreDbPath, git: gitSeam });
    assert.equal(task.base, base);
    // The gold commit's list still carries both (the grader needs them) ...
    assert.deepEqual(task.testFiles.slice().sort(), [`${ctmDir}/tests/existing.test.js`, `${ctmDir}/tests/gold-addition.test.js`]);
    // ... but only the one that exists at base is safe to NAME in the brief.
    assert.deepEqual(task.visibleTestFiles, [`${ctmDir}/tests/existing.test.js`]);

    const brief = taskLib.renderArmBrief(task);
    assert.ok(
      brief.includes(`- Run the relevant tests before you finish: \`(cd ${ctmDir} && node bin/run-test-suite.js tests/existing.test.js)\`.`),
      'the brief names the one test file the clone has',
    );
    assert.ok(!brief.includes('gold-addition'), 'the gold-added test file is never named in the brief');
    assert.equal(taskLib.taskTestCommand(task), `(cd ${ctmDir} && node bin/run-test-suite.js tests/existing.test.js)`);
    assert.equal(task.laneTip, laneTip);
  } finally {
    tracker.cleanup();
  }
});

test('a lane whose test files are all new in gold keeps the old generic line', () => {
  const slug = 'wp7-s14-goldonly';
  const agentDir = AGENT_DIR;
  const tracker = makeRepoTracker();
  try {
    const dir = tracker.make().dir;
    // Base has NO test file at all: the lane's test file does not exist in the arm's clone, so there is
    // nothing safe to name in the brief.
    writeFile(dir, `${agentDir}/src/app.js`, 'module.exports = 1;\n');
    commitAll(dir, 'base');
    git(['checkout', '-q', '-b', 'lane'], dir);
    writeFile(dir, `${agentDir}/src/app.js`, 'module.exports = 2;\n');
    writeFile(dir, `${agentDir}/tests/gold-only.test.js`, "require('node:test');\n");
    commitAll(dir, 'lane');
    git(['checkout', '-q', 'main'], dir);
    writeFile(dir, 'README.md', 'main\n');
    commitAll(dir, 'main moves on');
    git(['merge', '-q', '--no-ff', '-m', `land(${slug}-1) the lane`, 'lane'], dir);

    const coreDbPath = path.join(dir, 'core.db');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(coreDbPath);
    db.exec('CREATE TABLE program_lanes (slug TEXT PRIMARY KEY, lane_class TEXT, scope_md TEXT, done_criteria_json TEXT)');
    db.prepare('INSERT INTO program_lanes (slug, lane_class, scope_md, done_criteria_json) VALUES (?, ?, ?, ?)')
      .run(slug, 'T3', '# Scope\n\nMake the app work.\n', JSON.stringify([{ text: 'It works.' }]));
    db.close();

    const gitSeam = (args, opts = {}) => gitIn(opts.cwd || dir)(...args);
    const task = taskLib.resolveTask({ repoRoot: dir, slug, coreDbPath, git: gitSeam });
    assert.deepEqual(task.testFiles, [`${agentDir}/tests/gold-only.test.js`], 'the gold commit added this test');
    assert.deepEqual(task.visibleTestFiles, [], 'nothing exists at base, so nothing is named');
    assert.equal(taskLib.taskTestCommand(task), null);
    const brief = taskLib.renderArmBrief(task);
    assert.match(brief, /^- Run the relevant tests before you finish\.$/m);
    assert.ok(!brief.includes('run-hermetic'), 'the brief names no command for a test file the clone does not have');
  } finally {
    tracker.cleanup();
  }
});

test('a brief that says the tests cannot be run is refused, unless the task declares testsRunnable:false', () => {
  const pilot = [
    'You cannot run the code or tests here (the environment is not installed). Reason from the code.',
    'You cannot run the code or tests here.',
    'The tests cannot be run in this environment.',
    "You can't run the tests here.",
    'You are unable to run tests in this sandbox.',
    'Running the test suite is not possible in this container.',
  ];
  for (const line of pilot) {
    assert.equal(taskLib.briefRunnability(line, true).refused, true, `refused: ${line}`);
    assert.equal(taskLib.briefRunnability(line, true).line, line, 'the offending line is the one printed');
    const blind = taskLib.briefRunnability(line, false);
    assert.equal(blind.refused, false, `testsRunnable:false lets it through: ${line}`);
    assert.equal(blind.blind, true, `and labels the arm blind: ${line}`);
  }
  // An ordinary test instruction is never refused.
  for (const ok of [
    '- Run the relevant tests before you finish.',
    'Run the relevant tests before you finish, then report ready.',
    'Do not run the linter on vendored files.',
    'Tests pass in CI.',
  ]) {
    assert.deepEqual(taskLib.briefRunnability(ok, true), { refused: false, blind: false, line: null }, `not refused: ${ok}`);
  }
  // The refusal also fires on the RENDERED brief, not just a bare line.
  const rendered = taskLib.renderArmBrief({
    scopeMd: 'You cannot run the code or tests here (the environment is not installed). Reason from the code.',
    doneCriteria: [],
    testFiles: ['tests/a.test.js'],
  });
  assert.equal(taskLib.detectBlindBrief(rendered).refused, true);
});

test('a real grader bundle carries the f2p diagnostics and its class (absent -> candidate, present at base -> behaviour)', () => {
  const LABEL = 'greets with the hidden exact message';
  const testSource = [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { greet } = require('../src/greet.js');",
    `test('${LABEL}', () => {`,
    "  assert.strictEqual(greet(), 'HELLO WORLD');",
    '});',
    '',
  ].join('\n');

  function makeLane(baseGreet) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-wp7-grader-'));
    initRepo(dir);
    writeFile(dir, 'src/greet.js', baseGreet);
    const base = commitAll(dir, 'base');
    git(['checkout', '-q', '-b', 'lane'], dir);
    writeFile(dir, 'src/greet.js', "module.exports = { greet: () => 'HELLO WORLD' };\n");
    writeFile(dir, 'tests/demo.test.js', testSource);
    const laneTip = commitAll(dir, 'lane adds the failing-at-base test');
    return { dir, base, laneTip };
  }

  function gradeAtBase(lane, tag) {
    const task = {
      taskId: 'wp7-task',
      base: lane.base,
      laneTip: lane.laneTip,
      testFiles: ['tests/demo.test.js'],
      scopeMd: 'Make the greeter greet.',
      doneCriteria: ['It greets.'],
    };
    const workDir = path.join(lane.dir, `grader-${tag}`);
    const bundle = grader.buildGrader({ task, repoRoot: lane.dir, workDir, runs: 2, depsSourceRoot: null });
    const f2p = bundle.tests.filter((t) => t.kind === 'f2p');
    assert.deepEqual(f2p.map((t) => t.name), [LABEL]);
    const grade = grader.gradeHead({ bundle, clone: lane.dir, head: lane.base, workDir: path.join(lane.dir, `gh-${tag}`), depsSourceRoot: null });
    return { bundle, f2p: f2p[0], grade };
  }

  // The literal exists nowhere at the base commit (the test file is the lane's) -> an oracle gap.
  const absent = gradeAtBase(makeLane("module.exports = { greet: () => 'wrong' };\n"), 'absent');
  assert.equal(absent.f2p.diagnostics.operator, 'strictEqual');
  assert.equal(absent.f2p.diagnostics.expected, 'HELLO WORLD');
  assert.equal(absent.f2p.failureClass, grader.ORACLE_GAP_CANDIDATE, 'the bundle carries the class');
  assert.equal(absent.grade.resolved, false);
  assert.deepEqual(absent.grade.f2p.failed, [LABEL]);
  assert.equal(absent.grade.f2p.failures.length, 1);
  assert.equal(absent.grade.f2p.failures[0].failureClass, grader.ORACLE_GAP_CANDIDATE, 'the FAILED ROW carries the class');
  assert.equal(absent.grade.f2p.failures[0].diagnostics.expected, 'HELLO WORLD', 'and the assertion text');

  // The same literal IS in the base repo -> behaviour, not an oracle gap.
  const present = gradeAtBase(makeLane("// HELLO WORLD\nmodule.exports = { greet: () => 'wrong' };\n"), 'present');
  assert.equal(present.f2p.failureClass, grader.BEHAVIOUR);
  assert.equal(present.grade.f2p.failures[0].failureClass, grader.BEHAVIOUR);
});

test('a numeric strictEqual never borrows a quoted actual value as its literal', () => {
  const diagnostics = {
    error: "Expected values to be strictly equal:\n\n'three' !== 3", operator: 'strictEqual',
    expected: 3, expectedKind: 'number', actual: 'three', actualKind: 'string',
    text: "error: |-\n  Expected values to be strictly equal:\n\n  'three' !== 3\noperator: 'strictEqual'\nexpected: 3\nactual: 'three'",
  };
  assert.equal(grader.classifyFailure({ diagnostics, inputs: EMPTY_INPUTS, grepBase: () => false }), grader.BEHAVIOUR);
  const noExpected = { error: "got 'HELLO WORLD'", operator: 'strictEqual', expectedKind: null, text: "got 'HELLO WORLD'" };
  assert.equal(grader.classifyFailure({ diagnostics: noExpected, inputs: EMPTY_INPUTS, grepBase: () => false }),
    grader.ORACLE_GAP_CANDIDATE, 'the quoted fallback still applies when no expected was parsed');
});

// ── The prepare-time refusal of a blind arm brief ───────────────────────────────────

test('prepare refuses the pilot sentence with a non-zero exit, and labels the arm blind under testsRunnable:false', async () => {
  const slug = 'wp7-lane';
  const PILOT = 'You cannot run the code or tests here (the environment is not installed). Reason from the code.';

  // A real repo with `land(<slug>-…)` on main and a core.db carrying the lane's scope.
  function makeLane(scopeMd) {
    const dir = tempDir('wp7-prepare');
    initRepo(dir);
    writeFile(dir, 'src/app.js', 'module.exports = 1;\n');
    commitAll(dir, 'base');
    git(['checkout', '-q', '-b', 'lane'], dir);
    writeFile(dir, 'src/app.js', 'module.exports = 2;\n');
    commitAll(dir, 'lane change');
    git(['checkout', '-q', 'main'], dir);
    writeFile(dir, 'README.md', 'main\n');
    commitAll(dir, 'main moves on');
    git(['merge', '-q', '--no-ff', '-m', `land(${slug}-1) the lane`, 'lane'], dir);
    const coreDbPath = path.join(dir, 'core.db');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(coreDbPath);
    db.exec('CREATE TABLE program_lanes (slug TEXT PRIMARY KEY, lane_class TEXT, scope_md TEXT, done_criteria_json TEXT)');
    db.prepare('INSERT INTO program_lanes (slug, lane_class, scope_md, done_criteria_json) VALUES (?, ?, ?, ?)')
      .run(slug, 'T3', scopeMd, JSON.stringify([{ text: 'It works.' }]));
    db.close();
    return { dir, coreDbPath };
  }

  async function prepare(lane, extra = []) {
    const stateRoot = tempDir('wp7-state');
    const chunks = [];
    const io = { stdout: { write: () => true }, stderr: { write: (s) => { chunks.push(String(s)); return true; } } };
    const result = await cmdPrepare.run([
      '--run-id', 'wp7', '--tasks', slug, '--repo-root', lane.dir, '--core-db', lane.coreDbPath, '--state-root', stateRoot, ...extra,
    ], io);
    return { result, stateRoot, stderr: chunks.join('') };
  }

  // 1) The pilot sentence refuses the task: non-zero exit, the offending line printed, nothing written.
  const refused = await prepare(makeLane(`# Scope\n\n${PILOT}\n`));
  assert.equal(refused.result.exitCode, 1);
  assert.equal(refused.result.json.ok, false);
  assert.deepEqual(refused.result.json.tasks, [{ taskId: slug, error: 'blind_brief_refused', line: PILOT }]);
  assert.match(refused.stderr, /cannot run the code or tests here/);
  assert.equal(
    fs.existsSync(path.join(refused.stateRoot, 'fair-compare-hidden', 'wp7', 'tasks', slug, 'task.json')),
    false, 'a refused task writes no task.json',
  );

  // 2) `--tests-runnable 0` (the task declares its tests cannot be run) lets it through, labelled blind.
  const allowed = await prepare(makeLane(`# Scope\n\n${PILOT}\n`), ['--tests-runnable', '0']);
  assert.equal(allowed.result.exitCode, 0, JSON.stringify(allowed.result.json));
  const taskJson = JSON.parse(fs.readFileSync(path.join(allowed.stateRoot, 'fair-compare-hidden', 'wp7', 'tasks', slug, 'task.json'), 'utf8'));
  assert.equal(taskJson.blind, true, 'the record labels the arm blind');
  assert.equal(allowed.result.json.tasks[0].blind, true);
  assert.match(fs.readFileSync(path.join(allowed.stateRoot, 'fair-compare-hidden', 'wp7', 'tasks', slug, 'brief.md'), 'utf8'), /cannot run the code or tests here/);

  // 3) An ordinary scope is never refused and is not blind.
  const okRun = await prepare(makeLane('# Scope\n\nRun the relevant tests before you finish.\n'));
  assert.equal(okRun.result.exitCode, 0, JSON.stringify(okRun.result.json));
  assert.equal(okRun.result.json.tasks[0].blind, false);
});
