'use strict';

// The quarantine-unlimited fix-asap contract:
// the REPOSITORY-ROOT ledger -- tests/quarantine.json, whose entries name real
// root-tier tests and cite their settled deflake proof by content hash (tools/deflake.sh prints
// `deflake sha256:<16hex> P/N pass`; the log itself stays local and gitignored) -- is a ledger the
// planner knows.
//
// One list (tools/test-plan.js#LEDGER_DIRS) feeds three derivations, and each one has its own spelling
// hazard at the root: `${dir}/tests/...` is `/tests/...` when dir is the empty string, so the
// DEFLAKE_LOG_RE, QUARANTINE_LEDGERS and CHANGED_SLOW_TEST_RE constructions must all be built from a
// joining helper rather than string concatenation. These cases pin all three, so a future "add the
// root to LEDGER_DIRS" edit that forgets one derivation shows up here instead of as silent
// non-selection on main.
//
// The same class of gap one directory over: LEDGER_DIRS named only the two
// projects that happened to hold an entry, so every other project the gate runs tests for
// (create-memda, ctm-relay, installer, relay-plugin, shared-storage) had no ledger the planner could
// see and no deflake runner that would seal evidence for it. The cases below drive BOTH halves off
// tools/lib-repo-layout.js#projectDirs -- never a typed list -- so they cannot re-encode the bug.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { NAME_TO_PROJECT, projectDirs } = require('../tools/lib-repo-layout');
const { binScript } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
const LAYOUT_DIRS = projectDirs(REPO_ROOT);
const CTM_DIR = LAYOUT_DIRS.ctm;
// The agent project's directory is spelled tree-specifically (`memda` here, `memda` in the export),
// so it is looked up through the layout table rather than written as a bare key.
const AGENT_DIR = LAYOUT_DIRS[NAME_TO_PROJECT.get('@memda/agent')];
const DEFLAKE_SCRIPT = binScript('deflake.sh', __dirname);
const ROOT_LEDGER = 'tests/quarantine.json';
// [project id, this tree's directory for it]: the repository root first (the empty directory), then
// every project the layout table carries. The gate runs tests for exactly these
// (tools/test-gate-coverage.js PARENT_CLI_PROJECTS).
const GATE_PROJECTS = Object.freeze([['root', ''], ...Object.entries(LAYOUT_DIRS)]);
// A directory a gate runner reads a `tests-slow/` tier from: the repo root
// (tools/test-gate.sh root-selected), ctm (bin/run-test-suite.js --slow) and the agent project
// (packages/agent/tests/run-hermetic.js --slow). No other project has a slow runner -- create-memda has a
// tests-slow/ directory in this tree, and no phase runs it, which is exactly what this pins.
const SLOW_TIER_DIRS = new Set(['', CTM_DIR, AGENT_DIR]);
const ledgerFor = (dir) => (dir ? `${dir}/tests/quarantine.json` : ROOT_LEDGER);

function gitFixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-root-plan-fixture-'));
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(root, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
    assert.equal(result.status, 0, result.stderr);
  }
  return root;
}

function rootEntry(overrides = {}) {
  return {
    file: 'tests/root-owner.test.js',
    test: 'a known-broken root assertion',
    // `.deflake` logs are local, gitignored
    // evidence, so a schema-valid ledger `evidence` cites the settled proof by content hash.
    evidence: 'deflake sha256:0123456789abcdef 0/10 pass',
    owner: 'example-program',
    created: '2026-11-16',
    expires: '2026-11-30',
    ...overrides,
  };
}

test('the repository-root ledger is discovered and a change to it selects the test it names', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [ROOT_LEDGER]: JSON.stringify({ entries: [] }),
    'tests/root-owner.test.js': "require('node:test')('a known-broken root assertion', () => {});\n",
    'tests/root-sibling.test.js': "require('node:test')('sibling', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, ROOT_LEDGER), JSON.stringify({ entries: [rootEntry()] }));
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });

  assert.equal(plan.fallback, false);
  assert.equal(
    plan.uncertainty.some((row) => row.file === ROOT_LEDGER),
    false,
    'the repository-root ledger is a KNOWN ledger, never an unmapped input',
  );
  const owner = plan.dispositions.find((row) => row.file === 'tests/root-owner.test.js');
  assert.equal(owner.disposition, 'run', 'the entry owner is attributed');
  assert.ok(
    owner.reasons.some((reason) => reason.quarantineLedger === ROOT_LEDGER),
    `the attribution names the root ledger (${JSON.stringify(owner.reasons)})`,
  );
  assert.equal(
    plan.dispositions.find((row) => row.file === 'tests/root-sibling.test.js').disposition,
    'not-impacted',
    'a root test the entry does not name stays unimpacted',
  );
});

test('the other two derivations of the same list spell the root the same way', () => {
  const plan = require('../tools/test-plan');

  // DEFLAKE_LOG_RE: a root deflake log is observational metadata (it is what the root ledger's own
  // evidence strings name), never an unknown executable input; and the root alternative is anchored,
  // so it does not swallow a plain root file.
  assert.equal(
    plan.isObservationalChangeSet([{ status: 'M', to: 'tests/.deflake/root-owner-20260101.log' }]),
    true,
    'a repository-root deflake log is observational evidence',
  );
  assert.equal(
    plan.isObservationalChangeSet([{ status: 'M', to: 'tests/example.js' }]),
    false,
    'the root alternative matches deflake logs only',
  );

  // CHANGED_SLOW_TEST_RE: a changed root tests-slow file names itself, and the project spelling is
  // unchanged by the root entry.
  assert.deepEqual(
    plan.changedSlowTestFiles([{ status: 'M', to: 'tests-slow/example.test.js' }]),
    ['tests-slow/example.test.js'],
  );
  assert.deepEqual(
    plan.changedSlowTestFiles([{ status: 'M', to: `${CTM_DIR}/tests-slow/example.test.js` }]),
    [`${CTM_DIR}/tests-slow/example.test.js`],
    'the project spelling still matches',
  );
  assert.deepEqual(
    plan.changedSlowTestFiles([{ status: 'M', to: 'tests/example.test.js' }]),
    [],
    'a plain root test is not a tests-slow file',
  );
});

test('a malformed root ledger fails closed on its own component instead of being ignored', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const root = gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [ROOT_LEDGER]: JSON.stringify({ entries: [] }),
    'tests/root-owner.test.js': "require('node:test')('a known-broken root assertion', () => {});\n",
    'tests/root-sibling.test.js': "require('node:test')('sibling', () => {});\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, ROOT_LEDGER), '{');
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(
    plan.uncertainty.some((row) => row.file === ROOT_LEDGER && row.fallback === 'component' && row.component === 'root'),
    'a root ledger that cannot be read is uncertainty on the ROOT component, not silence',
  );
});

// A named failing file in EVERY project the gate runs resolves to that project's
// ledger -- its own, at `<project>/tests/quarantine.json`, spelled by the layout table rather than
// typed here. Before the fix LEDGER_DIRS named only the root, ctm and memda, so a ledger entry for
// any of the other five was `quarantine-ledger-unattributed` uncertainty and its owner was never
// attributed.
test('every gate-run project resolves to its own quarantine ledger', (t) => {
  const { buildPlan } = require('../tools/test-plan');
  const roots = [];
  t.after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

  for (const [id, dir] of GATE_PROJECTS) {
    const ledger = ledgerFor(dir);
    const prefix = dir ? `${dir}/` : '';
    // A ledger entry's `file` is spelled relative to the LEDGER'S OWN DIRECTORY (the planner's
    // ledgerPath() joins the two), so the same physical test is `<dir>/tests/x.test.js` as a plan
    // row and `tests/x.test.js` inside `<dir>/tests/quarantine.json`.
    const entryFile = `tests/example-${id}.test.js`;
    const owner = `${prefix}${entryFile}`;
    const root = gitFixture({
      'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
      [ledger]: JSON.stringify({ entries: [] }),
      [owner]: "require('node:test')('a known-broken assertion', () => {});\n",
      'tests/example-sibling.test.js': "require('node:test')('sibling', () => {});\n",
    });
    roots.push(root);

    fs.writeFileSync(path.join(root, ledger), JSON.stringify({
      entries: [{
        file: entryFile,
        test: 'a known-broken assertion',
        evidence: 'deflake sha256:0123456789abcdef 0/10 pass',
        owner: 'example-program',
        created: '2026-11-19',
        expires: '2026-12-19',
      }],
    }));
    const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });

    assert.equal(
      plan.uncertainty.some((row) => row.file === ledger),
      false,
      `${ledger} is a KNOWN ledger, never an unmapped input (project ${id})`,
    );
    const row = plan.dispositions.find((candidate) => candidate.file === owner);
    assert.ok(row, `${owner} appears in the plan (project ${id})`);
    assert.equal(row.disposition, 'run', `${owner} is attributed and runs (project ${id})`);
    assert.ok(
      row.reasons.some((reason) => reason.quarantineLedger === ledger),
      `the attribution for ${owner} names ${ledger} (${JSON.stringify(row.reasons)})`,
    );
    assert.equal(
      plan.dispositions.find((candidate) => candidate.file === 'tests/example-sibling.test.js').disposition,
      'not-impacted',
      'a test the entry does not name stays unimpacted',
    );
  }
});

// The two derivations that scan a path prefix spell every project the layout names -- and
// only the tiers that really carry a `tests-slow/` runner get one. A single list for both would
// silently select `packages/installer/tests-slow/*` and every other project's slow tree, which no gate
// phase runs (tests-integration/test-gate-classes.test/init/01.js).
test('the derivations spell every project directory the layout names', () => {
  const plan = require('../tools/test-plan');

  for (const [id, dir] of GATE_PROJECTS) {
    const prefix = dir ? `${dir}/` : '';
    assert.equal(
      plan.isObservationalChangeSet([{ status: 'M', to: `${prefix}tests/.deflake/example-20260101.log` }]),
      true,
      `${prefix}tests/.deflake/<log> is deflake evidence (project ${id})`,
    );
    assert.equal(
      plan.isObservationalChangeSet([{ status: 'M', to: `${prefix}tests/example.test.js` }]),
      false,
      `the ${id} alternative matches deflake logs only`,
    );

    const slow = `${prefix}tests-slow/example.test.js`;
    assert.deepEqual(
      plan.changedSlowTestFiles([{ status: 'M', to: slow }]),
      SLOW_TIER_DIRS.has(dir) ? [slow] : [],
      `${slow} is selected only where a slow runner reads it (project ${id})`,
    );
  }
});

// tools/deflake.sh resolves a file in any project the gate runs (the old
// `allowed` set refused all but ctm/memda) and still refuses a workspace the gate does not run.
// Both halves are read off the script's own refusal text: a resolved project reaches the
// existence check ("not found: <project>/<rel>"), a refused workspace never gets that far.
test('tools/deflake.sh resolves every gate-run project and still refuses other workspaces', () => {
  const script = DEFLAKE_SCRIPT;
  const run = (file) => spawnSync('bash', [script, file], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, ...sanitizedGitEnv() }, timeout: 120000,
  });

  for (const [id, dir] of GATE_PROJECTS) {
    if (!dir) continue; // the repo root has its own case block, exercised by every existing case
    const rel = `${dir}/tests-integration/example-does-not-exist.test.js`;
    const result = run(rel);
    assert.equal(result.status, 2, `${id}: ${result.stdout}${result.stderr}`);
    assert.match(
      result.stderr,
      /\[deflake\] not found: /,
      `${id} resolves and reaches its existence check, not the refusal (${result.stderr})`,
    );
    assert.doesNotMatch(result.stderr, /cannot determine project/, `${id} is no longer refused`);
  }

  for (const file of ['docs/site/tests/example.test.js', 'plugins/voice/tests/example.test.js']) {
    const result = run(file);
    assert.equal(result.status, 2, `${file}: ${result.stdout}${result.stderr}`);
    assert.match(
      result.stderr,
      /\[deflake\] cannot determine project for /,
      `${file} is a workspace the gate does not run and stays refused (${result.stderr})`,
    );
  }
});
