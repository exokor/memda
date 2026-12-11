'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync, execFileSync } = require('node:child_process');
const { projectDirs } = require('../tools/lib-repo-layout');

// The projects' directory names come from the layout table (tools/lib-repo-layout.js), never a
// literal. The fixtures below write files the planner
// classifies by project, so their names must be the ones this layout uses.
const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const AGENT_DIR = projectDirs(REPO_ROOT)['memda'];
const CREATE_MEMDA_DIR = projectDirs(REPO_ROOT)['create-memda'];

function gitFixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-plan-fixture-'));
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(root, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  return root;
}
function gitCommitAll(root, message) {
  for (const args of [['add', '.'], ['commit', '-qm', message]]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
}

test('quarantine removal runs only the changed entry owner, not the whole CTM component', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const ledger = `${CTM_DIR}/tests/quarantine.json`;
  const entry = {
    file: 'tests-integration/owner.test.js', test: 'known failure',
    evidence: 'tests/.deflake/owner.log 10/10 pass', owner: 'test-owner',
    created: '2026-10-01', expires: '2026-10-15',
  };
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [ledger]: JSON.stringify({ entries: [entry] }),
    [`${CTM_DIR}/tests-integration/owner.test.js`]: "require('node:test')('known failure', () => {});\n",
    [`${CTM_DIR}/tests-integration/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
    [`${CTM_DIR}/tests/dynamic-unrelated.test.js`]: "require('node:test')('dynamic', () => {});\nmodule.exports = require(process.env.TEST_TARGET);\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [] }));
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const disposition = (file) => plan.dispositions.find((row) => row.file === file);
  assert.equal(plan.fallback, false);
  assert.equal(plan.uncertainty.some((row) => row.file === ledger), false);
  assert.equal(disposition(`${CTM_DIR}/tests-integration/owner.test.js`).disposition, 'run');
  assert.ok(disposition(`${CTM_DIR}/tests-integration/owner.test.js`).reasons.some((reason) => reason.quarantineLedger === ledger));
  assert.equal(disposition(`${CTM_DIR}/tests-integration/sibling.test.js`).disposition, 'not-impacted');
  assert.equal(disposition(`${CTM_DIR}/tests/dynamic-unrelated.test.js`).disposition, 'not-impacted');
});

test('quarantine entry additions and edits select their Memda owner and preserve a literal reader', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const ledger = `${AGENT_DIR}/tests/quarantine.json`;
  const entry = {
    file: 'tests-integration/owner.test.js', test: 'known failure',
    evidence: 'tests/.deflake/owner.log 8/10 pass', owner: 'test-owner',
    created: '2026-10-01', expires: '2026-10-15',
  };
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [ledger]: JSON.stringify({ entries: [] }),
    [`${AGENT_DIR}/tests-integration/owner.test.js`]: "require('node:test')('known failure', () => {});\n",
    [`${AGENT_DIR}/tests-integration/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
    [`${AGENT_DIR}/tests/ledger-reader.test.js`]: "const fs = require('node:fs');\nconst path = require('node:path');\nrequire('node:test')('reader', () => fs.readFileSync(path.join(__dirname, 'quarantine.json'), 'utf8'));\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const disposition = (plan, file) => plan.dispositions.find((row) => row.file === file);
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [entry] }));
  const added = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(added.fallback, false);
  assert.equal(disposition(added, `${AGENT_DIR}/tests-integration/owner.test.js`).disposition, 'run');
  assert.equal(disposition(added, `${AGENT_DIR}/tests/ledger-reader.test.js`).disposition, 'run', 'literal graph reader remains selected');
  assert.equal(disposition(added, `${AGENT_DIR}/tests-integration/sibling.test.js`).disposition, 'not-impacted');

  gitCommitAll(root, 'add quarantine entry');
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [{ ...entry, note: 'new diagnosis' }] }));
  const edited = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(edited.fallback, false);
  assert.equal(disposition(edited, `${AGENT_DIR}/tests-integration/owner.test.js`).disposition, 'run', 'metadata edits verify the owning test');
  assert.equal(disposition(edited, `${AGENT_DIR}/tests-integration/sibling.test.js`).disposition, 'not-impacted');

  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [{ ...entry, file: 'tests-integration/sibling.test.js' }] }));
  const moved = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(moved.fallback, false);
  assert.equal(disposition(moved, `${AGENT_DIR}/tests-integration/owner.test.js`).disposition, 'run', 'the removed identity remains owned');
  assert.equal(disposition(moved, `${AGENT_DIR}/tests-integration/sibling.test.js`).disposition, 'run', 'the added identity is owned');
});

test('a newly added quarantine ledger selects its declared test owner', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const ledger = `${AGENT_DIR}/tests/quarantine.json`;
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [`${AGENT_DIR}/tests-integration/owner.test.js`]: "require('node:test')('known failure', () => {});\n",
    [`${AGENT_DIR}/tests-integration/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, `${AGENT_DIR}/tests`), { recursive: true });
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [{
    file: 'tests-integration/owner.test.js', test: 'known failure',
    evidence: 'tests/.deflake/owner.log 8/10 pass', owner: 'test-owner',
    created: '2026-10-01', expires: '2026-10-15',
  }] }));
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(plan.fallback, false);
  assert.equal(plan.dispositions.find((row) => row.file === `${AGENT_DIR}/tests-integration/owner.test.js`).disposition, 'run');
  assert.equal(plan.dispositions.find((row) => row.file === `${AGENT_DIR}/tests-integration/sibling.test.js`).disposition, 'not-impacted');
});

test('quarantine planning uses the immutable snapshot rather than later worktree contents', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const ledger = `${CTM_DIR}/tests/quarantine.json`;
  const entry = {
    file: 'tests-integration/owner.test.js', test: 'known failure',
    evidence: 'tests/.deflake/owner.log 10/10 pass', owner: 'test-owner',
    created: '2026-10-01', expires: '2026-10-15',
  };
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [ledger]: JSON.stringify({ entries: [entry] }),
    [`${CTM_DIR}/tests-integration/owner.test.js`]: "require('node:test')('known failure', () => {});\n",
    [`${CTM_DIR}/tests-integration/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [] }));
  gitCommitAll(root, 'remove quarantine entry');
  const base = execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: root, encoding: 'utf8' }).trim();
  // The committed removal is the snapshot's truth: re-adding the entry in the
  // worktree afterwards must not change the plan.
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [entry] }));
  const snapshot = buildPlan({ root, base, mode: 'snapshot' });
  assert.equal(snapshot.fallback, false);
  assert.equal(snapshot.dispositions.find((row) => row.file === `${CTM_DIR}/tests-integration/owner.test.js`).disposition, 'run');
  assert.equal(snapshot.dispositions.find((row) => row.file === `${CTM_DIR}/tests-integration/sibling.test.js`).disposition, 'not-impacted');
  assert.throws(() => buildPlan({ root, base, target: base, mode: 'snapshot' }), /snapshot target does not match actual HEAD/);
});

test('quarantine ledger uncertainty fails closed for malformed, duplicate, unknown, and deleted entries', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const ledger = `${CTM_DIR}/tests/quarantine.json`;
  const entry = {
    file: 'tests-integration/owner.test.js', test: 'known failure',
    evidence: 'tests/.deflake/owner.log 10/10 pass', owner: 'test-owner',
    created: '2026-10-01', expires: '2026-10-15',
  };
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [ledger]: JSON.stringify({ entries: [entry] }),
    [`${CTM_DIR}/tests-integration/owner.test.js`]: "require('node:test')('known failure', () => {});\n",
    [`${CTM_DIR}/tests-integration/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cases = [
    ['malformed', '{'],
    ['duplicate', JSON.stringify({ entries: [entry, entry] })],
    ['unknown', JSON.stringify({ entries: [{ ...entry, file: 'tests-integration/missing.test.js' }] })],
    ['traversal', JSON.stringify({ entries: [{ ...entry, file: '../owner.test.js' }] })],
    ['unsupported shape', JSON.stringify({ entries: [], version: 2 })],
  ];
  for (const [name, body] of cases) {
    fs.writeFileSync(path.join(root, ledger), body);
    const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
    assert.ok(plan.uncertainty.some((row) => row.file === ledger && row.fallback === 'component' && row.component === 'ctm'), name);
    assert.equal(plan.dispositions.find((row) => row.file === `${CTM_DIR}/tests-integration/sibling.test.js`).disposition, 'scheduled-broad-lane', name);
  }
  fs.unlinkSync(path.join(root, ledger));
  const deleted = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(deleted.uncertainty.some((row) => row.file === ledger && row.fallback === 'component' && row.component === 'ctm'));
});

test('a legacy duplicate in the base can be removed only when the target ledger is unique', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const ledger = `${CTM_DIR}/tests/quarantine.json`;
  const oldEntry = {
    file: 'tests-integration/owner.test.js', test: 'known failure',
    evidence: 'tests/.deflake/owner-old.log 0/5 pass', owner: 'test-owner',
    created: '2026-10-01', expires: '2026-10-06',
  };
  const currentEntry = { ...oldEntry, evidence: 'tests/.deflake/owner-new.log 2/3 pass', expires: '2026-10-12' };
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [ledger]: JSON.stringify({ entries: [oldEntry, currentEntry] }),
    [`${CTM_DIR}/tests-integration/owner.test.js`]: "require('node:test')('known failure', () => {});\n",
    [`${CTM_DIR}/tests-integration/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [currentEntry] }));
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(plan.fallback, false);
  assert.equal(plan.dispositions.find((row) => row.file === `${CTM_DIR}/tests-integration/owner.test.js`).disposition, 'run');
  assert.equal(plan.dispositions.find((row) => row.file === `${CTM_DIR}/tests-integration/sibling.test.js`).disposition, 'not-impacted');
  fs.writeFileSync(path.join(root, ledger), JSON.stringify({ entries: [oldEntry, currentEntry] }, null, 2));
  const stillDuplicated = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(stillDuplicated.uncertainty.some((row) => row.file === ledger && row.fallback === 'component'));
});

// Semantic input ownership: a lint-only data input -- the CTM file-size
// freeze ledger -- is owned by the G0 `ctm-lint` phase, never by a fictitious Node test
// owner. These cases are written against the reviewed option-A design: an optional typed
// `ownsPhase` on a contract, `plan.phaseObligations[]`, and version 2 for a phase-aware
// plan. Older consumers must reject a phase-aware plan instead of ignoring its obligation.
function phaseContract(overrides = {}) {
  return {
    id: 'ctm-file-size-freeze-ledger',
    component: 'ctm-file-size-lint',
    inputs: [`${CTM_DIR}/lint/file-size-freeze.json`],
    tests: [],
    lane: 'ctm-lint',
    command: 'cd packages/ctm && npm run lint',
    ownsPhase: { phase: 'ctm-lint', kind: 'lint' },
    ...overrides,
  };
}

test('a phase-only lint contract owns the freeze ledger without inventing a Node owner', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const freeze = `${CTM_DIR}/lint/file-size-freeze.json`;
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [phaseContract()] }),
    [freeze]: JSON.stringify({ version: 1, files: {} }),
    [`${CTM_DIR}/tests-integration/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, freeze), JSON.stringify({ version: 1, files: { [`${CTM_DIR}/lib/big.js`]: 2000 } }));

  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(plan.version, 2, 'a plan carrying a phase obligation is version 2');
  assert.deepEqual(plan.phaseObligations, [{
    file: freeze, contractId: 'ctm-file-size-freeze-ledger', phase: 'ctm-lint', kind: 'lint',
  }], 'the plan records the explicit lint obligation');
  assert.equal(plan.uncertainty.some((row) => row.file === freeze), false, 'a declared phase owner is not uncertain');
  assert.equal(plan.fallback, false, 'an explicit obligation needs no fallback');
  assert.equal(
    plan.dispositions.some((row) => (row.reasons || []).some((reason) => reason.via === freeze)),
    false,
    'no fictitious Node owner is manufactured for a lint-only data file',
  );
  assert.equal(
    plan.dispositions.find((row) => row.file === `${CTM_DIR}/tests-integration/sibling.test.js`).disposition,
    'not-impacted',
    'an unrelated CTM test is unimpacted',
  );
});

test('undeclared non-JS metadata keeps its component fallback, Root split plans and manifests included', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const groups = `${CTM_DIR}/tests/test-groups.json`;
  const splitPlan = 'lint/split-plans/example.json';
  const splitManifest = 'lint/split-manifests/example.json';
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [phaseContract()] }),
    [groups]: '{}',
    [splitPlan]: '{}',
    [splitManifest]: '{}',
    'tests/unrelated.test.js': "require('node:test')('unrelated', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of [groups, splitPlan, splitManifest]) fs.writeFileSync(path.join(root, file), JSON.stringify({ changed: true }));

  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const uncertainty = (file) => plan.uncertainty.find((row) => row.file === file);
  assert.equal(uncertainty(groups).fallback, 'component', 'an undeclared CTM metadata sibling still falls back by component');
  assert.equal(uncertainty(groups).component, 'ctm');
  assert.equal(uncertainty(splitPlan).fallback, 'component', 'Root split plans keep their fallback');
  assert.equal(uncertainty(splitPlan).component, 'root');
  assert.equal(uncertainty(splitManifest).fallback, 'component', 'Root split manifests keep their fallback');
  assert.equal(uncertainty(splitManifest).component, 'root');
});

test('a mixed change keeps the real Node consumer and records the lint obligation', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const freeze = `${CTM_DIR}/lint/file-size-freeze.json`;
  const production = `${CTM_DIR}/lib/api/sessions.js`;
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [phaseContract()] }),
    [freeze]: JSON.stringify({ version: 1, files: {} }),
    [production]: 'module.exports = 1;\n',
    [`${CTM_DIR}/tests-integration/reader.test.js`]: "const fs = require('node:fs');\nconst path = require('node:path');\nrequire('node:test')('reader', () => fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'sessions.js'), 'utf8'));\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, freeze), JSON.stringify({ version: 1, files: { [`${CTM_DIR}/lib/big.js`]: 2000 } }));
  fs.writeFileSync(path.join(root, production), 'module.exports = 2;\n');

  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(
    plan.dispositions.find((row) => row.file === `${CTM_DIR}/tests-integration/reader.test.js`).disposition,
    'run',
    'a real source-text reader is still selected by reach',
  );
  assert.equal(plan.phaseObligations.length, 1, 'the lint obligation is recorded alongside real Node ownership');
  assert.equal(plan.uncertainty.some((row) => row.file === freeze), false);
});

test('phase declarations are validated and an empty Node owner still fails closed', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const freeze = `${CTM_DIR}/lint/file-size-freeze.json`;
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [freeze]: JSON.stringify({ version: 1, files: {} }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, freeze), JSON.stringify({ version: 1, files: { [`${CTM_DIR}/lib/big.js`]: 2000 } }));
  const writeContracts = (contracts) => fs.writeFileSync(path.join(root, 'tests/test-contracts.json'), JSON.stringify({ version: 1, contracts }));

  const rejected = [
    ['nonempty tests', phaseContract({ tests: ['tests/whatever.test.js'] })],
    ['glob input', phaseContract({ inputs: [`${CTM_DIR}/lint/*.json`] })],
    ['parent traversal', phaseContract({ inputs: ['../lint/file-size-freeze.json'] })],
    ['absolute input', phaseContract({ inputs: ['/lint/file-size-freeze.json'] })],
    ['unknown kind', phaseContract({ ownsPhase: { phase: 'ctm-lint', kind: 'build' } })],
    // Structural phase rejections only: missing, non-string, and not a `*-lint` phase.
    // The planner carries no phase catalog, so an unknown-but-valid `foo-lint` is NOT
    // rejected here -- the gate fails it later as an absent known G0 phase.
    ['missing phase', phaseContract({ ownsPhase: { kind: 'lint' } })],
    ['non-string phase', phaseContract({ ownsPhase: { phase: 7, kind: 'lint' } })],
    ['not a lint phase', phaseContract({ ownsPhase: { phase: 'ctm-unit', kind: 'lint' } })],
  ];
  for (const [name, contract] of rejected) {
    writeContracts([contract]);
    assert.throws(() => buildPlan({ root, base: 'HEAD', mode: 'worktree' }), /ownsPhase/, name);
  }

  // No catalog duplication: a syntactically valid phase the planner does not know is
  // accepted as an obligation -- an absent G0 phase is the gate's failure to report.
  writeContracts([phaseContract({ ownsPhase: { phase: 'foo-lint', kind: 'lint' } })]);
  const unknownPhase = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(unknownPhase.phaseObligations, [{
    file: freeze, contractId: 'ctm-file-size-freeze-ledger', phase: 'foo-lint', kind: 'lint',
  }], 'an unknown but syntactically valid *-lint phase is recorded, not rejected');

  // The pre-existing invariant is untouched: an empty owner without ownsPhase still fails.
  writeContracts([{
    id: 'ctm-empty-node-owner', component: 'ctm-file-size-lint', inputs: [freeze], tests: [],
    lane: 'ctm-unit', command: 'cd packages/ctm && node bin/run-test-suite.js',
  }]);
  assert.throws(() => buildPlan({ root, base: 'HEAD', mode: 'worktree' }), /owns zero discovered runnable tests/, 'an empty Node owner without ownsPhase still fails');
});

test('a phase-aware plan is version 2 while a legacy plan stays version 1', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const { loadExecutionPlan, requiredPhases, requiredPlanFiles } = require('../tools/test-plan-consumer');
  const freeze = `${CTM_DIR}/lint/file-size-freeze.json`;
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [freeze]: JSON.stringify({ version: 1, files: {} }),
    'tests/legacy.test.js': "require('node:test')('legacy', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, freeze), JSON.stringify({ version: 1, files: { [`${CTM_DIR}/lib/big.js`]: 2000 } }));

  const legacy = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(legacy.version, 1, 'a plan with no phase obligation stays version 1');
  assert.equal(legacy.phaseObligations, undefined, 'version 1 carries no obligation field');

  const v1WithObligation = path.join(root, 'v1-with-obligation.json');
  fs.writeFileSync(v1WithObligation, JSON.stringify({
    version: 1, changes: [], dispositions: [], uncertainty: [],
    phaseObligations: [{ file: freeze, contractId: 'ctm-file-size-freeze-ledger', phase: 'ctm-lint', kind: 'lint' }],
  }));
  assert.throws(() => loadExecutionPlan(v1WithObligation), /version|phaseObligations/, 'the consumer rejects a reserved obligation on a version-1 plan');

  const phaseAware = path.join(root, 'phase-aware.json');
  fs.writeFileSync(phaseAware, JSON.stringify({
    version: 2, changes: [], dispositions: [], uncertainty: [],
    phaseObligations: [{ file: freeze, contractId: 'ctm-file-size-freeze-ledger', phase: 'ctm-lint', kind: 'lint' }],
  }));
  assert.doesNotThrow(() => loadExecutionPlan(phaseAware), 'the phase-aware consumer accepts an explicit version-2 obligation');

  assert.deepEqual(requiredPhases(legacy), [], 'a legacy plan owes no lint phase');
  assert.deepEqual(
    requiredPlanFiles(legacy).filter((file) => file.endsWith('file-size-freeze.json')), [],
    'a plan with no obligation grants the freeze ledger no Node owner',
  );

  // Two exact inputs, two phases declared out of order, plus one repeated phase: the canonical
  // projection is sorted and unique, and a phase name never becomes Node credit.
  const otherFreeze = `${CTM_DIR}/lint/other-freeze.json`;
  const multiObligation = path.join(root, 'phase-aware-multi.json');
  fs.writeFileSync(multiObligation, JSON.stringify({
    version: 2, changes: [], dispositions: [], uncertainty: [],
    phaseObligations: [
      { file: otherFreeze, contractId: 'ctm-other-freeze-ledger', phase: 'memda-lint', kind: 'lint' },
      { file: freeze, contractId: 'ctm-file-size-freeze-ledger', phase: 'ctm-lint', kind: 'lint' },
      { file: otherFreeze, contractId: 'ctm-other-freeze-ledger', phase: 'ctm-lint', kind: 'lint' },
    ],
  }));
  const multi = loadExecutionPlan(multiObligation);
  assert.deepEqual(requiredPhases(multi), ['ctm-lint', 'memda-lint'], 'phases are deduped and sorted, never in declaration order');
  assert.deepEqual(requiredPlanFiles(multi), [], 'a phase obligation is never a required Node file');
  assert.equal(
    requiredPlanFiles(multi).some((file) => file.includes('/lint/')), false,
    'no obligation input leaks into the Node required set',
  );
});

test('the planner rejects an imprecise ownsPhase declaration', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const freeze = `${CTM_DIR}/lint/file-size-freeze.json`;
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [freeze]: JSON.stringify({ version: 1, files: {} }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, freeze), JSON.stringify({ version: 1, files: { [`${CTM_DIR}/lib/big.js`]: 2000 } }));
  const writeContracts = (contracts) => fs.writeFileSync(path.join(root, 'tests/test-contracts.json'), JSON.stringify({ version: 1, contracts }));

  // The typed shape is exactly { phase, kind }: anything extra is a declaration bug, and the
  // contract id must be a canonical nonempty token (not blank, not a path expression).
  const rejected = [
    ['unexpected ownsPhase key', phaseContract({ ownsPhase: { phase: 'ctm-lint', kind: 'lint', extra: true } })],
    ['blank contract id', phaseContract({ id: '   ' })],
    ['NUL contract id', phaseContract({ id: 'ctm\0freeze-ledger' })],
    ['path-shaped contract id', phaseContract({ id: 'ctm/../freeze-ledger' })],
    ['trailing newline phase', phaseContract({ ownsPhase: { phase: 'ctm-lint\n', kind: 'lint' } })],
  ];
  for (const [name, contract] of rejected) {
    writeContracts([contract]);
    assert.throws(() => buildPlan({ root, base: 'HEAD', mode: 'worktree' }), /ownsPhase/, name);
  }
});

test('a version-2 plan denotes a nonempty, fully typed obligation set', (t) => {
  const { loadExecutionPlan } = require('../tools/test-plan-consumer');
  const freeze = `${CTM_DIR}/lint/file-size-freeze.json`;
  const root = gitFixture({ 'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, plan) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, JSON.stringify(plan));
    return file;
  };
  const obligation = { file: freeze, contractId: 'ctm-file-size-freeze-ledger', phase: 'ctm-lint', kind: 'lint' };
  const shell = { changes: [], dispositions: [], uncertainty: [] };

  // Version 2 is the phase-aware shape: the field must be present and nonempty, so a plan
  // cannot advertise the new version while silently carrying no obligation.
  assert.throws(() => loadExecutionPlan(write('v2-missing.json', { ...shell, version: 2 })),
    /phaseObligations/, 'version 2 without phaseObligations is rejected');
  assert.throws(() => loadExecutionPlan(write('v2-empty.json', { ...shell, version: 2, phaseObligations: [] })),
    /phaseObligations/, 'version 2 with an empty phaseObligations array is rejected');

  const malformed = [
    ['unexpected obligation key', { ...obligation, extra: true }],
    ['empty contract id', { ...obligation, contractId: '' }],
    ['non-string contract id', { ...obligation, contractId: 7 }],
    ['NUL contract id', { ...obligation, contractId: 'ctm\0freeze-ledger' }],
    ['path-shaped contract id', { ...obligation, contractId: 'a/../b' }],
    ['trailing newline phase', { ...obligation, phase: 'ctm-lint\n' }],
    ['glob file', { ...obligation, file: `${CTM_DIR}/lint/*.json` }],
    ['traversal file', { ...obligation, file: `${CTM_DIR}/lint/../lint/file-size-freeze.json` }],
    ['NUL file', { ...obligation, file: `${CTM_DIR}/lint/file-size-freeze\u0000.json` }],
  ];
  for (const [name, row] of malformed) {
    const file = write(`v2-${name.replace(/[^a-z0-9]+/gi, '-')}.json`, { ...shell, version: 2, phaseObligations: [row] });
    assert.throws(() => loadExecutionPlan(file), /phaseObligations|obligation/, name);
  }

  // The field is the typed array itself (not a bag a reader could iterate as nothing), and the
  // same identity twice is a duplicate rather than two obligations.
  assert.throws(() => loadExecutionPlan(write('v2-nonarray.json', { ...shell, version: 2, phaseObligations: { ...obligation } })),
    /phaseObligations|array/, 'a non-array phaseObligations is rejected');
  assert.throws(() => loadExecutionPlan(write('v2-duplicate.json', { ...shell, version: 2, phaseObligations: [obligation, { ...obligation }] })),
    /duplicate/, 'the same obligation identity twice is rejected');

  // The same identity is still accepted when it is exact.
  assert.doesNotThrow(() => loadExecutionPlan(write('v2-valid.json', { ...shell, version: 2, phaseObligations: [obligation] })));
});


test('the checked-in CTM freeze declaration dispatches the ledger to its lint phase', (t) => {
  const { buildPlan, loadContracts } = require('../tools/test-plan');
  const freeze = `${CTM_DIR}/lint/file-size-freeze.json`;
  const owners = loadContracts().filter((row) => row.id === 'ctm-file-size-freeze-ledger');
  assert.equal(owners.length, 1, 'the checked-in registry must declare exactly one freeze-ledger owner');
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: owners }),
    [freeze]: JSON.stringify({ version: 1, files: {} }),
    [`${CTM_DIR}/tests/unrelated.test.js`]: "require('node:test')('unrelated', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, freeze), JSON.stringify({ version: 1, files: { 'lib/big.js': 2000 } }));
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(plan.phaseObligations, [{
    file: freeze, contractId: 'ctm-file-size-freeze-ledger', phase: 'ctm-lint', kind: 'lint',
  }]);
  assert.equal(plan.version, 2);
  assert.deepEqual(plan.uncertainty.filter((row) => row.file === freeze), []);
  assert.deepEqual(require('../tools/test-plan-consumer').requiredPlanFiles(plan), [],
    'the real lint declaration must never grant Node coverage for this ledger');
});
