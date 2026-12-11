'use strict';

// Every count-keyed ratchet lint accepts `--relocate-baseline <source=destination,...>` and
// passes/fails per the recorded cohort ceiling, through the shared module
// packages/ctm/lib/baseline-relocation.js. No in-tree writes: every fixture is a mkdtemp tree.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.join(__dirname, '..');
const {
  parseRelocationSpecification,
  relocationContains,
  relocationTotals,
  relocationViolations,
  applyRelocation,
} = require('../packages/ctm/lib/baseline-relocation.js');

// ---------------------------------------------------------------------------------------------
// The shared module itself
// ---------------------------------------------------------------------------------------------

test('parseRelocationSpecification accepts <source=destination,...> and trims trailing slashes', () => {
  assert.deepEqual(parseRelocationSpecification('src/index.js=src/runtime/,src/init'), {
    source: 'src/index.js',
    destinations: ['src/runtime', 'src/init'],
  });
  assert.throws(() => parseRelocationSpecification('src/index.js'), /requires <source=destination/);
  assert.throws(() => parseRelocationSpecification('=src/runtime'), /requires/);
});

test('relocationContains matches the source exactly and the destinations by prefix', () => {
  const relocation = { source: 'src/index.js', destinations: ['src/runtime'] };
  assert.equal(relocationContains(relocation, 'src/index.js'), true);
  assert.equal(relocationContains(relocation, 'src/runtime'), true);
  assert.equal(relocationContains(relocation, 'src/runtime/a.js'), true);
  assert.equal(relocationContains(relocation, 'src/runtimeSibling/a.js'), false);
  assert.equal(relocationContains(relocation, 'src/other.js'), false);
});

test('relocationTotals sums the cohort and relocationViolations reports an over-ceiling cohort', () => {
  const scan = {
    'src/index.js': { count: 1 },
    'src/runtime/a.js': { count: 2 },
    'src/other.js': { count: 5 },
  };
  const relocation = { source: 'src/index.js', destinations: ['src/runtime'], ceilings: { count: 2 } };
  assert.deepEqual(relocationTotals(scan, relocation), { count: 3 });
  assert.deepEqual(
    relocationViolations(scan, [relocation]),
    ['relocation src/index.js: count cohort count 3 exceeds ceiling 2'],
  );
  assert.deepEqual(relocationViolations(scan, [{ ...relocation, ceilings: { count: 3 } }]), []);
});

test('applyRelocation moves the ceiling onto the destination rows and records the cohort', () => {
  const baseline = { version: 1, files: { 'src/index.js': { count: 2 } } };
  const result = applyRelocation(baseline, 'src/index.js=src/runtime', {
    scanTable: { 'src/index.js': { count: 1 }, 'src/runtime/a.js': { count: 1 } },
  });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.baseline.files, { 'src/index.js': { count: 1 }, 'src/runtime/a.js': { count: 1 } });
  assert.deepEqual(result.baseline.relocations, [
    { source: 'src/index.js', destinations: ['src/runtime'], ceilings: { count: 2 } },
  ]);
});

// ---------------------------------------------------------------------------------------------
// Every count-keyed ratchet lint, driven through its own CLI on a fixture tree
// ---------------------------------------------------------------------------------------------

const LINT_SCRIPTS = {
  silentCatch: path.join(repoRoot, 'tools', 'silent-catch-lint.js'),
  toastKey: path.join(repoRoot, 'packages', 'ctm', 'bin', 'toast-key-lint.js'),
  sessionAccess: path.join(repoRoot, 'packages', 'ctm', 'bin', 'session-access-lint.js'),
  flagLint: path.join(repoRoot, 'tools', 'flag-lint.js'),
  statusVerdict: path.join(repoRoot, 'packages', 'ctm', 'bin', 'status-verdict-lint.js'),
  deadline: path.join(repoRoot, 'packages', 'ctm', 'bin', 'deadline-lint.js'),
  ddl: path.join(repoRoot, 'tools', 'ddl-outside-runner-lint.js'),
  occluding: path.join(repoRoot, 'packages', 'ctm', 'bin', 'occluding-dom-writer-lint.js'),
  submissionWireName: path.join(repoRoot, 'packages', 'ctm', 'bin', 'submission-wire-name-lint.js'),
};

function writeTree(root, files) {
  for (const [name, source] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-${prefix}-`));
}

function runLint(script, args, cwd, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

// One row per lint: how to seed a baseline containing only the SOURCE row, and how to rerun the
// lint in relocation mode. `grow` seeds a destination file holding the counted site twice, so the
// cohort total (2) exceeds the recorded ceiling (1).
const LINT_CASES = [
  {
    name: 'silent-catch',
    script: LINT_SCRIPTS.silentCatch,
    snippet: 'try { work(); } catch {}\n',
    config: { roots: ['src'], exclude: [], recognizedSinks: [], baselinePath: 'silent-catch-baseline.json' },
    configName: 'silent-catch.config.json',
    writeFlag: '--write-baseline',
    env: (project) => ({ CTM_SILENT_CATCH_LINT_ROOT: project }),
  },
  {
    name: 'toast-key',
    script: LINT_SCRIPTS.toastKey,
    snippet: "toast('relocate fixture', { type: 'error' });\n",
    config: { roots: ['src'], baselinePath: 'lint/toast-key-baseline.json' },
    configName: 'toast-key.config.json',
    baselineBase: 'project',
  },
  {
    name: 'session-access',
    script: LINT_SCRIPTS.sessionAccess,
    snippet: 'const found = sessions.get(id);\n',
    config: { roots: ['src'], exclude: [], include: ['*.js'], baselinePath: 'session-access-baseline.json' },
    configName: 'session-access.config.json',
    tableKind: 'counts',
    writeFlag: '--update-baseline',
    env: (project) => ({ CTM_SESSION_ACCESS_LINT_ROOT: project }),
  },
  {
    name: 'flag-read',
    script: LINT_SCRIPTS.flagLint,
    snippet: 'const value = process.env.CTM_RELOCATE_FIXTURE;\n',
    config: { roots: ['src'], exclude: [], prefixes: ['CTM'], baselinePath: 'flag-read-baseline.json' },
    configName: 'flag-read.config.json',
    writeFlag: '--init-baseline',
    // flag-read rows are SETS of flag names, so growth needs a second, distinct name.
    growSnippet: 'const a = process.env.CTM_RELOCATE_FIXTURE;\nconst b = process.env.CTM_RELOCATE_EXTRA;\n',
  },
  {
    name: 'status-verdict',
    script: LINT_SCRIPTS.statusVerdict,
    snippet: "const verdict = { status: 'running', reason: 'relocate fixture' };\n",
    config: {
      roots: ['src'],
      exclude: [],
      verdictStatuses: ['running'],
      allowedReasonPrefixes: [],
      ledgerFiles: [],
      baselinePath: 'status-verdict-baseline.json',
    },
    configName: 'status-verdict.config.json',
  },
  {
    name: 'deadline',
    script: LINT_SCRIPTS.deadline,
    snippet: 'function arm() {\n  setTimeout(() => {}, 1000);\n}\n',
    config: (files) => ({ projectRoot: '..', files, baselinePath: 'deadline-baseline.json' }),
    configName: 'deadline.config.json',
    tableKind: 'counts',
    writeFlag: '--update-baseline',
    // deadline-lint only scans the files its config names, so the destination must exist up front.
    seedFiles: { 'src/runtime/a.js': '// fixture\n' },
    // deadline-lint only scans the files its config names, so the destination has to be listed.
    configPaths: ['src/index.js', 'src/runtime/a.js'],
  },
  {
    name: 'ddl-outside-runner',
    script: LINT_SCRIPTS.ddl,
    snippet: "db.exec('CREATE TABLE relocate_fixture (a TEXT)');\n",
    config: { roots: ['src'], exclude: [], sanctioned: [], baselinePath: 'ddl-outside-runner-baseline.json' },
    configName: 'ddl-outside-runner.config.json',
  },
  {
    name: 'occluding-dom-writer',
    script: LINT_SCRIPTS.occluding,
    snippet: "function showOverlay() { document.body.classList.add('overlay'); }\n",
    config: {
      roots: ['src'],
      writeVerbs: ['show', 'dismiss', 'set'],
      coverNouns: ['Overlay'],
      baselinePath: 'occluding-dom-writer-baseline.json',
    },
    configName: 'occluding-dom-writer.config.json',
  },
];

function baselinePathFor(testCase, project) {
  const configRel = path.join('lint', testCase.configName);
  const configPath = path.join(project, configRel);
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  // Most lints resolve `baselinePath` against their config's directory; toast-key resolves it
  // against its cwd (the project root).
  const base = testCase.baselineBase === 'project' ? project : path.dirname(configPath);
  return path.resolve(base, raw.baselinePath);
}

// Build a project whose baseline records exactly one counted site in src/index.js, then move that
// site into src/runtime/a.js (the `--relocate-baseline` input shape).
function buildCase(testCase, { destinationCopies }) {
  const project = tmpDir(testCase.name);
  const source = testCase.snippet;
  writeTree(project, { 'src/index.js': source, ...(testCase.seedFiles || {}) });
  const configRel = path.join('lint', testCase.configName);
  const configValue = typeof testCase.config === 'function'
    ? testCase.config(testCase.configPaths)
    : testCase.config;
  writeTree(project, { [configRel]: `${JSON.stringify(configValue, null, 2)}\n` });
  const configPath = path.join(project, configRel);
  const env = testCase.env ? testCase.env(project) : {};
  const seeded = runLint(testCase.script, ['--config', configPath, testCase.writeFlag || '--write-baseline'], project, env);
  assert.equal(seeded.status, 0, `${testCase.name} seed failed: ${seeded.stderr}`);
  const baselinePath = baselinePathFor(testCase, project);
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const sourceRow = testCase.table(baseline)['src/index.js'];
  assert.ok(sourceRow, `${testCase.name}: seeded baseline has no src/index.js row`);
  // The move: the counted site now lives in src/runtime/a.js, copied once (or twice to grow), and
  // the entry keeps only its loader -- exactly what a split leaves behind.
  writeTree(project, {
    'src/index.js': '// split entry loader\n',
    'src/runtime/a.js': destinationCopies > 1 && testCase.growSnippet
      ? testCase.growSnippet
      : source.repeat(destinationCopies),
  });
  return { project, configPath, baselinePath, env, table: (document) => testCase.table(document) };
}

// `table(baselineDocument)` extracts the counts table for that lint's schema.
function tableOf(kind) {
  if (kind === 'counts') return (document) => document.counts || {};
  if (kind === 'flat') return (document) => document;
  return (document) => document.files || {};
}

for (const testCase of LINT_CASES) {
  testCase.table = tableOf(testCase.tableKind);
  test(testCase.name + ' relocates a cohort ceiling and refuses cohort growth', () => {
    const moved = buildCase(testCase, { destinationCopies: 1 });
    const relocation = runLint(
      testCase.script,
      ['--config', moved.configPath, '--relocate-baseline', 'src/index.js=src/runtime'],
      moved.project,
      moved.env,
    );
    assert.equal(relocation.status, 0, `${testCase.name} relocation failed: ${relocation.stderr}`);
    const after = testCase.table(JSON.parse(fs.readFileSync(moved.baselinePath, 'utf8')));
    assert.ok(after['src/runtime/a.js'], `${testCase.name}: destination row missing after relocation`);
    assert.ok(!after['src/index.js'], `${testCase.name}: source row survived the relocation`);

    const grown = buildCase(testCase, { destinationCopies: 2 });
    const refused = runLint(
      testCase.script,
      ['--config', grown.configPath, '--relocate-baseline', 'src/index.js=src/runtime'],
      grown.project,
      grown.env,
    );
    assert.notEqual(refused.status, 0, `${testCase.name}: cohort growth was admitted`);
    assert.match(refused.stderr, /exceeds ceiling/, `${testCase.name} refusal text: ${refused.stderr}`);
  });
}

test('submission-wire-name-lint relocates a cohort ceiling and refuses cohort growth', () => {
  const script = LINT_SCRIPTS.submissionWireName;
  const frame = "send({ type: 'submit-prompt-status', messageUuid: uuid });\n";
  const project = tmpDir('submission-wire-name');
  writeTree(project, {
    'server.js': frame,
    'lib/memda/turn.js': '// fixture\n',
    'lib/prompt-submission-contract.js': '// fixture\n',
    'public/js/prompt-submission-client.js': '// fixture\n',
  });
  const baselinePath = path.join(project, 'lint', 'submission-wire-name-baseline.json');
  writeTree(project, {
    'lint/submission-wire-name-baseline.json': `${JSON.stringify({
      'server.js': { 'submit-prompt-status': 1, 'memda-user': 0, 'input-dropped': 0 },
    }, null, 2)}\n`,
  });
  // The move: the legacy frame now lives in the destination file, not in server.js.
  writeTree(project, { 'server.js': '// fixture\n', 'lib/memda/turn.js': frame });
  const relocation = runLint(script, ['--relocate-baseline', 'server.js=lib/memda'], project);
  assert.equal(relocation.status, 0, relocation.stderr);
  const after = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(after['lib/memda/turn.js']['submit-prompt-status'], 1);
  assert.ok(!after['server.js'], `source row survived: ${JSON.stringify(after)}`);

  const grown = tmpDir('submission-wire-name-grown');
  writeTree(grown, {
    'server.js': '// fixture\n',
    'lib/memda/turn.js': frame.repeat(2),
    'lib/prompt-submission-contract.js': '// fixture\n',
    'public/js/prompt-submission-client.js': '// fixture\n',
    'lint/submission-wire-name-baseline.json': `${JSON.stringify({
      'server.js': { 'submit-prompt-status': 1, 'memda-user': 0, 'input-dropped': 0 },
    }, null, 2)}\n`,
  });
  const refused = runLint(script, ['--relocate-baseline', 'server.js=lib/memda'], grown);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /exceeds ceiling/);
});

test('off-protocol-send-lint relocates a cohort ceiling and refuses cohort growth', () => {
  const { relocateBaseline } = require('../packages/ctm/bin/off-protocol-send-lint.js');
  const project = tmpDir('off-protocol-send');
  const baselinePath = path.join(project, 'off-protocol-send-baseline.json');
  fs.writeFileSync(baselinePath, `${JSON.stringify({ 'src/index.js': 1 }, null, 2)}\n`);

  const ok = relocateBaseline(baselinePath, { 'src/index.js': 0, 'src/runtime/a.js': 1 }, 'src/index.js=src/runtime');
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  const written = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(written['src/runtime/a.js'], 1);

  const grownPath = path.join(project, 'grown-baseline.json');
  fs.writeFileSync(grownPath, `${JSON.stringify({ 'src/index.js': 1 }, null, 2)}\n`);
  const refused = relocateBaseline(grownPath, { 'src/runtime/a.js': 2 }, 'src/index.js=src/runtime');
  assert.equal(refused.ok, false);
  assert.match(refused.failures.join('\n'), /exceeds ceiling/);
});
