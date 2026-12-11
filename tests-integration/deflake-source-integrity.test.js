'use strict';
// Immutable copied-script fixtures, partitioned from the gate routing contracts, plus the shared
// owned-world helpers in tests/helpers/deflake-source-world.js. The archive cases, the
// metadata-bound archive leaf reads and the snapshot-lifecycle cases live in their own
// sibling files so every integration file stays inside the 300 s budget's 75 s per-file headroom.
// No test name, assertion or fixture behaviour changed: each moved block is byte-identical
// to the one that left this file.
// @test-inputs: ../tools/deflake-source-snapshot.js ../tools/deflake-source-pin.js ../tools/wait-for.js ../tools/strict-node-attempt-evidence.js ../tools/test-result-schema.js ../tools/test-process-launcher.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { sh, gitEnvFor, makeDeflakeFixture, runDeflake, PASSING_DEFLAKE_RUNNER, deflakeCampaignRoot, requireCampaignHistory, CTM_DIR } = require('../tests/helpers/deflake-fixture');
// The directory of the gate-run project this file's case proves newly accepted -- looked up in
// THIS tree's layout table rather than spelled literally, exactly as CTM_DIR/AGENT_DIR are, so the
// fixture names the directory the export really uses (`packages/installer/` here, `packages/installer/`
// there) and the file adds no layout literal for tools/layout-literal-lint.js to ratchet against.
const { REPO_ROOT, projectDirs } = require('../tools/lib-repo-layout');
const CREATE_MEMDA_DIR = projectDirs(REPO_ROOT)['create-memda'];
const { ROOT_TEST_REL, OWNER_PID, makeRootTierFixture, runOwnedStrictAttempt, runFrozenVerb, runOwnedCapturedCampaign, runOwnedCapturedWorld, SOURCE_PIN_REF_PREFIX, SOURCE_PIN_UNVERIFIED, sourcePinRef, sourcePinIdentity, sourcePinLeaf, sealCapturedWorld, assertSealedSourcePin } = require('../tests/helpers/deflake-source-world');

function rootEvidenceLog(fixture) {
  return fs.readFileSync(path.join(fixture.root, 'tests', '.deflake', 'sample-20991231.log'), 'utf8');
}

function prepareSnapshot(fixture, project) {
  return sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, project, ROOT_TEST_REL, 'sample', fixture.stamp, OWNER_PID], fixture.root, fixture.env).trim();
}

test("R11g accepts the repo-root project '.' and every gate-run project the layout names, and still refuses every other unknown project string", (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const testFile = path.join(fixture.root, ROOT_TEST_REL);
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.writeFileSync(testFile, '// root-tier fixture\n');
  fs.mkdirSync(path.join(fixture.root, 'tests', '.deflake'), { recursive: true });
  // A project the gate runs and the layout names -- create-memda, whose own `create-memda-unit` phase
  // tests this tree -- is accepted by the snapshot helper exactly as tools/deflake.sh already resolves
  // it (tools/deflake-source-snapshot.js#deflakeProjects now DERIVES the set from
  // tools/lib-repo-layout.js#projectDirs). create-memda was previously in this refused list, which
  // contradicted the wrapper's own contract and is how a create-memda red could be quarantined but
  // never deflaked. Only a workspace the layout does NOT name, and a non-project string, stays
  // refused.
  fs.mkdirSync(path.join(fixture.root, CREATE_MEMDA_DIR, 'tests', '.deflake'), { recursive: true });
  fs.writeFileSync(path.join(fixture.root, CREATE_MEMDA_DIR, ROOT_TEST_REL), '// create-memda fixture\n');
  for (const project of ['docs/site', 'plugins/voice', '..', 'tests', 'root', `${CTM_DIR}/tests`]) {
    assert.throws(() => prepareSnapshot(fixture, project), /invalid deflake project/, `'${project}' must stay refused`);
  }
  const recordPath = prepareSnapshot(fixture, '.');
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const frozen = path.join(record.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
  try {
    assert.equal(record.project, '.');
    assert.equal(record.rel, ROOT_TEST_REL);
    assert.equal(record.selectedFile, ROOT_TEST_REL);
    assert.equal(path.dirname(record.logFile), path.join(fs.realpathSync(fixture.root), 'tests', '.deflake'));
    assert.deepEqual(record.excludedOriginFiles, ['tests/.deflake/sample-20991231.log']);
    sh('node', [frozen, 'check', recordPath, 'snapshot'], fixture.root, fixture.env);
    assert.equal(fs.readFileSync(path.join(record.snapshotRoot, ROOT_TEST_REL), 'utf8'), '// root-tier fixture\n');
    // A non-root gate-run project the layout names prepares and snapshots the same way -- the
    // acceptance the two-name list denied. Its own frozen helper cleans the snapshot up.
    const cwRecordPath = prepareSnapshot(fixture, CREATE_MEMDA_DIR);
    const cwRecord = JSON.parse(fs.readFileSync(cwRecordPath, 'utf8'));
    assert.equal(cwRecord.project, CREATE_MEMDA_DIR);
    assert.equal(cwRecord.rel, ROOT_TEST_REL);
    assert.equal(cwRecord.selectedFile, path.join(CREATE_MEMDA_DIR, ROOT_TEST_REL));
    assert.equal(path.dirname(cwRecord.logFile), path.join(fs.realpathSync(fixture.root), CREATE_MEMDA_DIR, 'tests', '.deflake'));
    assert.equal(fs.readFileSync(path.join(cwRecord.snapshotRoot, path.join(CREATE_MEMDA_DIR, ROOT_TEST_REL)), 'utf8'), '// create-memda fixture\n');
    const cwFrozen = path.join(cwRecord.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
    // The frozen owner's own `check` reads the record back through deflakeProjects too, so this also
    // proves the second call site (readRecord) accepts a non-root gate-run project, not just prepare.
    sh('node', [cwFrozen, 'check', cwRecordPath, 'snapshot'], fixture.root, fixture.env);
    sh('node', [cwFrozen, 'cleanup', cwRecordPath], fixture.root, fixture.env);
  } finally {
    sh('node', [frozen, 'cleanup', recordPath], fixture.root, fixture.env);
  }
});

test('R11g root-tier repetitions are classified from the run itself, never from exit status alone', (t) => {
  const cases = [
    {
      name: 'a root test that really fails',
      source: `
        const { test } = require('node:test');
        test('root fixture failure', () => { throw new Error('root fixture failure'); });
      `,
      result: 'FAIL',
      log: [/# fail 1/, /root fixture failure/],
    },
    {
      name: 'a root run that prints a passing TAP summary and then exits 1',
      source: `
        console.log(['TAP version 13', '1..1', 'ok 1 - synthetic', '# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# duration_ms 1'].join('\\n'));
        process.exitCode = 1;
      `,
      result: 'FAIL',
      log: [/\\# fail 0/, /# fail 1/],
    },
    {
      name: 'a root run that exits 0 with no TAP summary',
      source: '// the wrapper stub exits 0 here without running anything\n',
      result: 'INCOMPLETE',
      stubExit: '0',
      log: [],
    },
  ];
  for (const entry of cases) {
    const fixture = makeRootTierFixture(t, entry.source);
    const marker = path.join(fixture.tmpRoot, 'root-command.json');
    const result = runDeflake(fixture, {
      DEFLAKE_ROOT_COMMAND: marker,
      ...(entry.stubExit === undefined ? {} : { DEFLAKE_ROOT_STUB_EXIT: entry.stubExit }),
    });
    assert.notEqual(result.status, 0, `${entry.name} must not qualify: ${result.out}`);
    assert.match(result.out, new RegExp(`run 1/1: ${entry.result}\\b`), `${entry.name}: ${result.out}`);
    assert.match(result.out, /TALLY: 0\/1 passed/, entry.name);
    const log = rootEvidenceLog(fixture);
    assert.match(log, new RegExp(`=== run 1/1: ${entry.result} `), entry.name);
    assert.match(log, /^TALLY: 0\/1 passed/m, entry.name);
    for (const pattern of entry.log) assert.match(log, pattern, `${entry.name}: ${pattern}`);
    if (entry.result === 'INCOMPLETE') assert.doesNotMatch(log, /^1\.\.\d+/m, `${entry.name}: no TAP summary reached the log`);
    const command = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.deepEqual(command.argv, ['--phase', 'deflake-root', '--', 'node', '--test', '--test-reporter=tap', ROOT_TEST_REL], entry.name);
    assert.ok(command.cwd.startsWith(path.join(fs.realpathSync(fixture.root), '.worktrees', 'deflake-snapshot-')), `${entry.name} runs from the immutable snapshot root: ${command.cwd}`);
  }
});

for (const directory of [false, true]) {
test(`R11g rejects imported external ${directory ? 'directory' : 'file'} links including forced-staged ignored source before any attempt`, (t) => {
    const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
    fs.mkdirSync(path.join(fixture.project, 'tests', '.deflake'), { recursive: true });
    const external = path.join(fixture.tmpRoot, 'external-source');
    fs.mkdirSync(external);
    const helper = path.join(external, 'helper.js');
    fs.writeFileSync(helper, "module.exports='one';\n");
    fs.mkdirSync(path.join(fixture.project, 'lib'));
    const relative = directory ? `${CTM_DIR}/lib/link-dir` : `${CTM_DIR}/lib/link-file.js`;
    fs.symlinkSync(directory ? external : helper, path.join(fixture.root, relative));
    fs.writeFileSync(path.join(fixture.project, 'tests', 'sample.test.js'), `module.exports=require('../lib/${directory ? 'link-dir/helper.js' : 'link-file.js'}');\n`);
    fs.appendFileSync(path.join(fixture.root, '.gitignore'), relative + '\n');
    sh('git', ['add', '-f', '--', relative], fixture.root, fixture.env);
    let recordPath;
    try {
      recordPath = sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, CTM_DIR, 'tests/sample.test.js', 'sample', fixture.stamp, OWNER_PID], fixture.root, fixture.env).trim();
    } catch (error) {
      assert.match(String(error.stderr || error.message), /source link boundary/);
      assert.ok(String(error.stderr || error.message).includes(relative), 'the imported first-party link is the refused input');
      assert.equal(String(error.stderr || error.message).includes(external), false);
      return;
    }
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    const frozen = path.join(record.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
    const selected = path.join(record.snapshotRoot, record.selectedFile);
    const read = () => sh('node', ['-e', 'process.stdout.write(require(process.argv[1]))', selected], fixture.root, fixture.env).trim();
    try {
      sh('node', [frozen, 'check', recordPath, 'snapshot'], fixture.root, fixture.env);
      assert.equal(read(), 'one');
      fs.writeFileSync(helper, "module.exports='two';\n");
      assert.equal(read(), 'two');
      sh('node', [frozen, 'check', recordPath, 'snapshot'], fixture.root, fixture.env);
      assert.fail(`external imported source changed one→two under unchanged captured tree ${record.sourceTree}`);
    } finally {
      sh('node', [frozen, 'cleanup', recordPath], fixture.root, fixture.env);
    }
});
}

for (const kind of ['file', 'directory', 'root']) {
test(`R11g source links preserve internal ${kind} aliases and fence their captured referent bytes`, (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  assert.equal(sh('git', ['ls-tree', 'HEAD', '--', 'node_modules', path.join(CTM_DIR, 'node_modules')], fixture.root, fixture.env).trim(), '',
    'borrowed dependency fixtures must be untracked, never a source-link exception');
  fs.mkdirSync(path.join(fixture.project, 'tests', '.deflake'), { recursive: true });
  const library = path.join(fixture.project, 'lib');
  fs.mkdirSync(path.join(library, 'owned'), { recursive: true });
  fs.writeFileSync(path.join(library, 'owned', 'helper.js'), "module.exports='internal';\n");
  // The `root` kind aliases the repository root: its walk up from `<CTM_DIR>/lib` depends on how deep
  // the project sits (`../..` here, `../../..` under the export's packages/).
  fs.symlinkSync(kind === 'file' ? 'owned/helper.js' : kind === 'directory' ? 'owned' : path.posix.relative(path.posix.join(CTM_DIR, 'lib'), '.'), path.join(library, 'source-alias'));
  const suffix = kind === 'file' ? '' : kind === 'directory' ? '/helper.js' : `/${CTM_DIR}/lib/owned/helper.js`;
  fs.writeFileSync(path.join(fixture.project, 'tests', 'sample.test.js'), `module.exports=require('../lib/source-alias${suffix}');\n`);
  const recordPath = sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, CTM_DIR, 'tests/sample.test.js', 'sample', fixture.stamp, OWNER_PID], fixture.root, fixture.env).trim();
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const frozen = path.join(record.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
  try {
    sh('node', [frozen, 'check', recordPath, 'snapshot'], fixture.root, fixture.env);
    assert.equal(sh('node', ['-e', 'process.stdout.write(require(process.argv[1]))', path.join(record.snapshotRoot, record.selectedFile)], fixture.root, fixture.env).trim(), 'internal');
    fs.writeFileSync(path.join(record.snapshotRoot, CTM_DIR, 'lib/owned/helper.js'), "module.exports='changed';\n");
    assert.throws(() => sh('node', [frozen, 'check', recordPath, 'snapshot'], fixture.root, fixture.env), /source drift/);
  } finally {
    sh('node', [frozen, 'cleanup', recordPath], fixture.root, fixture.env);
  }
});
}

test('R11g source links refuse broken and looping captured inputs', (t) => {
  for (const [name, destination] of [['broken', 'missing'], ['looping', 'looping']]) {
    const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
    fs.mkdirSync(path.join(fixture.project, 'tests', '.deflake'), { recursive: true });
    fs.symlinkSync(destination, path.join(fixture.project, name));
    assert.throws(() => sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, CTM_DIR, 'tests/sample.test.js', 'sample', fixture.stamp, OWNER_PID], fixture.root, fixture.env), /source link boundary/);
  }
});

test('R11g immutable repetitions reject test, source and HEAD drift before another attempt', async (t) => {
  for (const mutation of ['test', 'source', 'HEAD']) {
    const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
    const capture = path.join(fixture.root, '.git', 'attempts');
    fs.writeFileSync(path.join(fixture.project, 'bin', 'run-test-suite.js'), `
      ${PASSING_DEFLAKE_RUNNER}
      const path = require('node:path');
      fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
      const target = ${JSON.stringify(mutation)} === 'test' ? process.argv[2] : '../source.js';
      if (${JSON.stringify(mutation)} === 'HEAD') {
        require('node:child_process').execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'controlled HEAD drift'], { cwd: process.cwd(), env: process.env });
      } else fs.writeFileSync(path.resolve(process.cwd(), target), 'changed during execution\\n');
    `);
    sh('git', ['add', '-A'], fixture.root, gitEnvFor(fixture.root));
    sh('git', ['commit', '-qm', 'fixture'], fixture.root, gitEnvFor(fixture.root));
    fixture.args[2] = '3';
    const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: capture });
    assert.notEqual(result.status, 0, `${mutation} mutation must refuse qualification: ${result.out}`);
    assert.match(result.out, /source.*drift|snapshot.*changed/i);
    assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
    assert.equal(fs.readFileSync(capture, 'utf8'), 'attempt\n', 'drift stops before the next repetition');
  }
});

test('R11g source snapshot includes dirty and untracked execution bytes and rejects origin drift', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const capture = path.join(fixture.tmpRoot, 'seen.json');
  fs.writeFileSync(path.join(fixture.project, 'tests', 'sample.test.js'), 'staged-only different bytes\n');
  sh('git', ['add', path.join(CTM_DIR, 'tests/sample.test.js')], fixture.root, gitEnvFor(fixture.root));
  fs.writeFileSync(path.join(fixture.project, 'tests', 'sample.test.js'), 'dirty disk bytes\n');
  fs.writeFileSync(path.join(fixture.project, 'untracked.js'), 'module.exports = "untracked execution bytes";\n');
  fs.writeFileSync(path.join(fixture.project, 'bin', 'run-test-suite.js'), `
    ${PASSING_DEFLAKE_RUNNER}
    fs.writeFileSync(process.env.DEFLAKE_SEEN, JSON.stringify({ cwd: process.cwd(), test: fs.readFileSync(process.argv[2], 'utf8'), untracked: require('../untracked') }));
    fs.writeFileSync(process.env.DEFLAKE_ORIGIN_TEST, 'origin changed during fixed execution\\n');
  `);
  const indexBefore = sh('git', ['write-tree'], fixture.root, gitEnvFor(fixture.root));
  const headBefore = sh('git', ['rev-parse', 'HEAD'], fixture.root, gitEnvFor(fixture.root));
  const result = runDeflake(fixture, { DEFLAKE_SEEN: capture, DEFLAKE_ORIGIN_TEST: path.join(fixture.project, 'tests', 'sample.test.js') });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /source drift: origin tree changed/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  const seen = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(seen.test, 'dirty disk bytes\n'); assert.equal(seen.untracked, 'untracked execution bytes');
  assert.ok(seen.cwd.startsWith(path.join(fs.realpathSync(fixture.root), '.worktrees', 'deflake-snapshot-')));
  assert.equal(sh('git', ['write-tree'], fixture.root, gitEnvFor(fixture.root)), indexBefore, 'the caller\'s index is untouched');
  assert.equal(sh('git', ['rev-parse', 'HEAD'], fixture.root, gitEnvFor(fixture.root)), headBefore);
  // This refusal is a
  // TERMINAL check -- it happens after the one attempt was executed and recorded -- so the
  // campaign's per-run raw evidence must still be the exact tuple the source record names
  // when it refuses. The unchanged EXIT cleanup may already have released the snapshot;
  // this asserts retained temporary diagnostics only, never a native or application close.
  const recordPath = result.out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, result.out);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(record.evidence.length, 1, 'the refused campaign recorded exactly its one attempt');
  const [evidence] = record.evidence;
  for (const [label, rawPath] of [['run log', evidence.runLog], ['run result', evidence.runResult]]) {
    const rawStat = fs.lstatSync(rawPath);
    assert.equal(rawStat.isFile() && !rawStat.isSymbolicLink(), true, `the refused campaign retained ${label} as an owned regular file`);
    assert.equal(fs.readFileSync(rawPath).length > 0, true, `the retained ${label} is readable`);
  }
  const retainedResult = JSON.parse(fs.readFileSync(evidence.runResult, 'utf8'));
  assert.equal(retainedResult.verdict, 'PASS', 'the retained run result is the synthetic producer\'s PASS receipt');
  assert.equal(retainedResult.lane, 'SYNTHETIC-deflake-fixture');
  assert.equal(retainedResult.tree, record.snapshotTree);
  assert.equal(retainedResult.tests.length, 1);
  assert.equal(retainedResult.tests[0].file, record.rel);
  assert.equal(retainedResult.tests[0].attempts[0].exitCode, 0);
  const bodies = fs.readdirSync(fixture.tmpRoot).filter((name) => name.startsWith('deflake-body.'));
  assert.equal(bodies.length, 1, `exactly one sanitized body leaf remains under the owned TMPDIR: ${result.out}`);
  const bodyStat = fs.lstatSync(path.join(fixture.tmpRoot, bodies[0]));
  assert.equal(bodyStat.isFile() && !bodyStat.isSymbolicLink(), true, 'the retained sanitized body is an owned regular file');
  assert.equal(fs.readFileSync(path.join(fixture.tmpRoot, bodies[0]), 'utf8').length > 0, true, 'the retained sanitized body is readable');
});

test('R11g selected source links cannot escape the materialized project; internal relative links remain valid', (t) => {
  for(const absolute of [true,false]) {
    const fixture=makeDeflakeFixture(t,`${PASSING_DEFLAKE_RUNNER}\nconst path=require('node:path');fs.writeFileSync(process.env.DEFLAKE_RUNNER_MARKER,JSON.stringify({resolved:fs.realpathSync(path.resolve(process.argv[2])),loaded:require(path.resolve(process.argv[2]))}));`);
    const testFile=path.join(fixture.project,'tests/sample.test.js'),actual=path.join(fixture.project,'tests/actual.test.js'),dependency=path.join(fixture.project,'dependency.js');
    fs.writeFileSync(dependency,'module.exports="owned dependency";\n');fs.writeFileSync(actual,"module.exports=require('../dependency');\n");fs.unlinkSync(testFile);fs.symlinkSync(absolute?fs.realpathSync(actual):'actual.test.js',testFile);
    sh('git',['add','-A'],fixture.root,gitEnvFor(fixture.root));sh('git',['commit','-qm','selected source link'],fixture.root,gitEnvFor(fixture.root));
    const indexBefore=sh('git',['ls-files','--stage','-z'],fixture.root,gitEnvFor(fixture.root)),headBefore=sh('git',['rev-parse','HEAD'],fixture.root,gitEnvFor(fixture.root));
    const marker=path.join(fixture.tmpRoot,'runner-marker');const result=runDeflake(fixture,{DEFLAKE_RUNNER_MARKER:marker});
    if(absolute){assert.notEqual(result.status,0,result.out);assert.match(result.out,/selected.*materialized|selected.*snapshot project/);assert.equal(fs.existsSync(marker),false,'escaped source must refuse before the runner');assert.doesNotMatch(result.out,/evidence string for quarantine\.json/);}
    else{assert.equal(result.status,0,result.out);const seen=JSON.parse(fs.readFileSync(marker,'utf8'));assert.equal(seen.loaded,'owned dependency');assert.ok(seen.resolved.startsWith(path.join(fs.realpathSync(fixture.root),'.worktrees','deflake-snapshot-')));}
    assert.equal(sh('git',['ls-files','--stage','-z'],fixture.root,gitEnvFor(fixture.root)),indexBefore);assert.equal(sh('git',['rev-parse','HEAD'],fixture.root,gitEnvFor(fixture.root)),headBefore);assert.equal(fs.readFileSync(dependency,'utf8'),'module.exports="owned dependency";\n');
  }
});

test('R11g dependency declaration mismatch and installed manifest drift never qualify repetitions', (t) => {
  for (const mutateDuringRun of [false, true]) {
    const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
    const modules = path.join(fixture.project, 'node_modules'); if (fs.lstatSync(modules, { throwIfNoEntry: false })) fs.unlinkSync(modules);
    const installed = path.join(modules, 'owned-package', 'package.json'); fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, JSON.stringify({ name: 'owned-package', version: mutateDuringRun ? '1.0.0' : '2.0.0' }));
    fs.writeFileSync(path.join(fixture.project, 'package.json'), JSON.stringify({ dependencies: { 'owned-package': '1.0.0' } }));
    fs.writeFileSync(path.join(fixture.project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { 'owned-package': '1.0.0' } }, 'node_modules/owned-package': { version: '1.0.0' } } }));
    const attempts = path.join(fixture.tmpRoot, 'attempts');
    fs.writeFileSync(path.join(fixture.project, 'bin', 'run-test-suite.js'), `
      ${PASSING_DEFLAKE_RUNNER}
      fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
      fs.writeFileSync(process.env.DEFLAKE_INSTALLED_MANIFEST, JSON.stringify({ name: 'owned-package', version: '2.0.0' }));
    `);
    fixture.args[2] = '2';
    const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts, DEFLAKE_INSTALLED_MANIFEST: installed });
    assert.notEqual(result.status, 0, result.out); assert.match(result.out, /declared\/installed dependency manifest mismatch/);
    assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
    assert.equal(fs.existsSync(attempts), mutateDuringRun);
    if (mutateDuringRun) assert.equal(fs.readFileSync(attempts, 'utf8'), 'attempt\n', 'borrowed installation drift stops before another repetition');
  }
});

test('R11g a file: (link) dependency is checked against the version of the lock entry it resolves to', (t) => {
  for (const installedVersion of ['0.1.0', '0.2.0']) {
    const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
    const modules = path.join(fixture.project, 'node_modules'); if (fs.lstatSync(modules, { throwIfNoEntry: false })) fs.unlinkSync(modules);
    const installed = path.join(modules, 'linked-package', 'package.json'); fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, JSON.stringify({ name: 'linked-package', version: installedVersion }));
    fs.writeFileSync(path.join(fixture.project, 'package.json'), JSON.stringify({ dependencies: { 'linked-package': 'file:../linked-src' } }));
    fs.writeFileSync(path.join(fixture.project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { 'linked-package': 'file:../linked-src' } }, '../linked-src': { name: 'linked-package', version: '0.1.0' }, 'node_modules/linked-package': { resolved: '../linked-src', link: true } } }));
    fixture.args[2] = '1';
    const result = runDeflake(fixture, {});
    if (installedVersion === '0.1.0') { assert.doesNotMatch(result.out, /dependency manifest mismatch/); assert.equal(result.status, 0, result.out); }
    else { assert.notEqual(result.status, 0, result.out); assert.match(result.out, /declared\/installed dependency manifest mismatch: [^\n]*linked-package/); }
  }
});

test('R11g a workspace sub with node_modules and no lock of its own reads declaration/install evidence from the root lock', (t) => {
  // This repository is a single-root npm workspace (`workspaces: ["packages/*"]`, ONE root
  // package-lock.json, hoisted install), so the CTM project carries a node_modules but no
  // package-lock.json of its own. tools/deflake-source-snapshot.js#toolchain must read its
  // declaration/lock evidence from the ROOT lock's `packages['packages/ctm']` entry and resolve
  // the installed manifest from the sub's own node_modules first, then the hoisted root
  // node_modules -- while every real mismatch still refuses. Each case pins one dimension.
  const cases = [
    { name: 'a sub-local install resolves and qualifies', hoisted: false, declared: '1.0.0', locked: '1.0.0', installed: '1.0.0' },
    { name: 'a hoisted root install resolves and qualifies', hoisted: true, declared: '1.0.0', locked: '1.0.0', installed: '1.0.0' },
    { name: 'an installed manifest that disagrees with the root lock still refuses', hoisted: false, declared: '1.0.0', locked: '1.0.0', installed: '2.0.0', refuse: /declared\/installed dependency manifest mismatch: [^\n]*workspace-package/ },
    { name: 'a sub declaration that disagrees with the root lock entry still refuses', hoisted: false, declared: '2.0.0', locked: '1.0.0', installed: '2.0.0', refuse: /source drift: packages\/ctm declaration\/lock dependencies changed/ },
  ];
  for (const entry of cases) {
    const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
    const subModules = path.join(fixture.project, 'node_modules');
    const subModulesStat = fs.lstatSync(subModules, { throwIfNoEntry: false });
    if (subModulesStat) { if (subModulesStat.isSymbolicLink()) fs.unlinkSync(subModules); else fs.rmSync(subModules, { recursive: true, force: true }); }
    fs.mkdirSync(subModules, { recursive: true });
    if (entry.hoisted) {
      // The borrowed root node_modules link points at the checkout's own install; replace it with a
      // private directory this fixture owns, so the manifest can live ONLY there (the hoisted shape).
      const rootModules = path.join(fixture.root, 'node_modules');
      const rootModulesStat = fs.lstatSync(rootModules, { throwIfNoEntry: false });
      if (rootModulesStat) { if (rootModulesStat.isSymbolicLink()) fs.unlinkSync(rootModules); else fs.rmSync(rootModules, { recursive: true, force: true }); }
      fs.mkdirSync(path.join(rootModules, 'workspace-package'), { recursive: true });
      fs.writeFileSync(path.join(rootModules, 'workspace-package', 'package.json'), JSON.stringify({ name: 'workspace-package', version: entry.installed }));
    } else {
      const installed = path.join(subModules, 'workspace-package', 'package.json');
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.writeFileSync(installed, JSON.stringify({ name: 'workspace-package', version: entry.installed }));
    }
    fs.writeFileSync(path.join(fixture.project, 'package.json'), JSON.stringify({ dependencies: { 'workspace-package': entry.declared } }));
    // Deliberately NO `packages/ctm/package-lock.json`: the declaration/lock evidence is the root
    // lock's workspace entry, and the version check reads the root lock's hoisted key.
    fs.writeFileSync(path.join(fixture.root, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { workspaces: ['packages/*'] },
        [CTM_DIR]: { dependencies: { 'workspace-package': entry.locked } },
        'node_modules/workspace-package': { version: entry.locked },
      },
    }));
    const result = runDeflake(fixture, {});
    // A refusal never qualifies, so it prints no evidence string; a qualifying campaign always does
    // (tools/deflake.sh prints it for every completed campaign), so only the refusal asserts its absence.
    if (entry.refuse) {
      assert.notEqual(result.status, 0, `${entry.name}: ${result.out}`);
      assert.match(result.out, entry.refuse, `${entry.name}: ${result.out}`);
      assert.doesNotMatch(result.out, /evidence string for quarantine\.json/, entry.name);
    } else assert.equal(result.status, 0, `${entry.name}: ${result.out}`);
  }
});

test('R11g a workspace install root is mirrored into the snapshot: an in-repo member resolves to the SNAPSHOT, a third-party entry stays borrowed', (t) => {
  // The defect: this repository is ONE npm workspace (`workspaces: ["packages/*"]`, a single hoisted
  // root install), so npm materializes a member as a link INSIDE node_modules
  // (`node_modules/@fixture/member -> ../../packages/member`). A WHOLESALE borrowed link for the root
  // install therefore resolved a snapshot's own `packages/member/**` back into the ORIGIN checkout, and
  // the deflake run exercised bytes it never claimed to test (hermetic-env-parity: the expected
  // `<snapshot>/packages/shared/sandbox-shims/gh` came out as the origin's). The fix mirrors the
  // install instead and rebinds the member to the snapshot -- the same rule the gate's disposable
  // worktrees already follow -- while a third-party entry stays the origin install's own entry.
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const memberDir = path.join(fixture.root, 'packages', 'member');
  fs.mkdirSync(path.join(memberDir, 'sandbox-shims'), { recursive: true });
  fs.writeFileSync(path.join(memberDir, 'package.json'), JSON.stringify({ name: '@fixture/member', version: '1.0.0' }));
  fs.writeFileSync(path.join(memberDir, 'sandbox-shims', 'gh'), 'member shim bytes\n');
  fs.writeFileSync(path.join(fixture.root, 'package.json'), JSON.stringify({ name: 'fixture-root', private: true, workspaces: ['packages/*'], dependencies: { 'third-party-dep': '1.0.0' } }));
  fs.writeFileSync(path.join(fixture.root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: { '': { dependencies: { 'third-party-dep': '1.0.0' } }, 'node_modules/third-party-dep': { version: '1.0.0' } },
  }));
  // The third-party package is installed OUTSIDE the fixture tree, so "still borrowed from the origin
  // install" is a decidable fact rather than "resolves somewhere plausible".
  const outside = path.join(fixture.tmpRoot, 'origin-install', 'third-party-dep');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'package.json'), JSON.stringify({ name: 'third-party-dep', version: '1.0.0' }));
  fs.writeFileSync(path.join(outside, 'index.js'), "module.exports='third-party';\n");
  // The fixture's borrowed link to THIS checkout's install is replaced by a real node_modules this
  // case owns, so the two sides of the assertion are under the test's control.
  const modules = path.join(fixture.root, 'node_modules');
  const borrowed = fs.lstatSync(modules, { throwIfNoEntry: false });
  if (borrowed) fs.unlinkSync(modules);
  fs.mkdirSync(path.join(modules, '@fixture'), { recursive: true });
  fs.symlinkSync('../../packages/member', path.join(modules, '@fixture', 'member'));
  fs.symlinkSync(outside, path.join(modules, 'third-party-dep'));
  // tools/deps-doctor.js owns the workspace plan this helper reuses. The fixture copies this script
  // and its DECLARED helpers (tests/helpers/deflake-fixture.js), not the whole bin tree, so the case
  // installs the real bytes beside them.
  fs.copyFileSync(path.join(REPO_ROOT, REPO_BIN_DIR, 'deps-doctor.js'), path.join(fixture.scripts, 'deps-doctor.js'));
  fs.mkdirSync(path.join(fixture.root, 'tests', '.deflake'), { recursive: true });
  fs.writeFileSync(path.join(fixture.root, ROOT_TEST_REL), '// root-tier workspace fixture\n');
  sh('git', ['add', '-A'], fixture.root, gitEnvFor(fixture.root));
  sh('git', ['commit', '-qm', 'workspace-shaped origin'], fixture.root, gitEnvFor(fixture.root));
  const recordPath = prepareSnapshot(fixture, '.');
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const frozen = path.join(record.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
  try {
    const snapshotModules = path.join(record.snapshotRoot, 'node_modules');
    // 1. The install root is a REAL directory: a wholesale link to the origin's install is the defect.
    assert.equal(fs.lstatSync(snapshotModules).isSymbolicLink(), false, 'the snapshot install root is never a borrowed link');
    assert.equal(fs.lstatSync(snapshotModules).isDirectory(), true);
    // 2. The in-repo member resolves to the SNAPSHOT's own package directory ...
    const memberShim = fs.realpathSync(path.join(snapshotModules, '@fixture', 'member', 'sandbox-shims', 'gh'));
    assert.equal(memberShim, fs.realpathSync(path.join(record.snapshotRoot, 'packages', 'member', 'sandbox-shims', 'gh')));
    assert.ok(memberShim.startsWith(`${fs.realpathSync(record.snapshotRoot)}${path.sep}`), `the member resolves inside the snapshot: ${memberShim}`);
    assert.notEqual(memberShim, fs.realpathSync(path.join(fixture.root, 'packages', 'member', 'sandbox-shims', 'gh')));
    // 3. ... while the third-party entry is still the ORIGIN install's own entry.
    const thirdParty = path.join(snapshotModules, 'third-party-dep');
    assert.equal(fs.lstatSync(thirdParty).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(thirdParty), fs.realpathSync(path.join(modules, 'third-party-dep')));
    // 4. The record says the same thing, and the frozen helper agrees about all of it.
    const link = record.generatedLinks.find((row) => row.path === 'node_modules');
    assert.equal(link.target, fs.realpathSync(modules));
    assert.equal(Array.isArray(link.entries), true, 'a workspace install root is recorded as a mirror');
    assert.equal(link.entries.find((entry) => entry.path === 'node_modules/@fixture/member').target, fs.realpathSync(path.join(record.snapshotRoot, 'packages', 'member')));
    assert.equal(link.entries.find((entry) => entry.path === 'node_modules/third-party-dep').target, fs.realpathSync(outside));
    const agreed = runFrozenVerb(fixture, [frozen, 'check', recordPath, 'snapshot']);
    assert.equal(agreed.status, 0, agreed.out);
    // 5. Failure path: re-point the member at the ORIGIN -- the defect, reproduced by hand -- and the
    //    frozen helper must refuse rather than accept a snapshot that would run the origin's bytes.
    fs.unlinkSync(path.join(snapshotModules, '@fixture', 'member'));
    fs.symlinkSync(path.join(fixture.root, 'packages', 'member'), path.join(snapshotModules, '@fixture', 'member'));
    const redirected = runFrozenVerb(fixture, [frozen, 'check', recordPath, 'snapshot']);
    assert.notEqual(redirected.status, 0, `a member that resolves into the origin must be refused: ${redirected.out}`);
    assert.match(redirected.out, /generated dependency entry target changed|generated dependency entry resolves outside its own tree/);
    // 6. Failure path: the wholesale borrow of the whole install is refused by its own type check.
    fs.rmSync(snapshotModules, { recursive: true, force: true });
    fs.symlinkSync(fs.realpathSync(modules), snapshotModules);
    const wholesale = runFrozenVerb(fixture, [frozen, 'check', recordPath, 'snapshot']);
    assert.notEqual(wholesale.status, 0, `a wholesale install link must be refused: ${wholesale.out}`);
    assert.match(wholesale.out, /generated dependency mirror type changed/);
  } finally {
    sh('node', [frozen, 'cleanup', recordPath], fixture.root, fixture.env);
  }
});

test('R11g force-staged ignored source uses current disk bytes without changing the caller index', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const relativeDependency = 'forced-ignored-inputs/dep \tline\n[0].js';
  const dependency = path.join(fixture.project, relativeDependency);
  fs.mkdirSync(path.dirname(dependency));
  fs.appendFileSync(path.join(fixture.root, '.gitignore'), `\n${CTM_DIR}/forced-ignored-inputs/\n`);
  fs.writeFileSync(dependency, 'module.exports = "staged bytes";\n');
  sh('git', ['--literal-pathspecs', 'add', '-f', '--', `${CTM_DIR}/${relativeDependency}`], fixture.root, gitEnvFor(fixture.root));
  fs.writeFileSync(dependency, 'module.exports = "actual disk bytes";\n');
  const seen = path.join(fixture.tmpRoot, 'seen');
  fs.writeFileSync(path.join(fixture.project, 'bin', 'run-test-suite.js'), `
    ${PASSING_DEFLAKE_RUNNER}
    fs.writeFileSync(process.env.DEFLAKE_SEEN, require(${JSON.stringify(`../${relativeDependency}`)}));
    fs.writeFileSync(require('node:path').join(process.cwd(), ${JSON.stringify(relativeDependency)}), 'changed execution dependency\\n');
  `);
  const indexBefore = sh('git', ['ls-files', '--stage', '-z'], fixture.root, gitEnvFor(fixture.root));
  const result = runDeflake(fixture, { DEFLAKE_SEEN: seen });
  assert.equal(fs.existsSync(seen), true, 'the force-staged dependency must exist in the execution snapshot');
  assert.equal(fs.readFileSync(seen, 'utf8'), 'actual disk bytes', 'staged bytes identify a path, not the executed contents');
  assert.notEqual(result.status, 0, result.out); assert.match(result.out, /source drift: snapshot tree changed/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  assert.equal(sh('git', ['ls-files', '--stage', '-z'], fixture.root, gitEnvFor(fixture.root)), indexBefore);
});

test('R11g unmerged real-index records refuse preparation without mutating the index', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const blob = sh('git', ['rev-parse', `HEAD:${CTM_DIR}/tests/sample.test.js`], fixture.root, gitEnvFor(fixture.root)).trim();
  execFileSync('git', ['update-index', '--index-info'], { cwd: fixture.root, env: { ...sanitizedGitEnv(), ...gitEnvFor(fixture.root) }, input: `100644 ${blob} 2\t${CTM_DIR}/unmerged.js\n`, encoding: 'utf8' });
  const before = sh('git', ['ls-files', '--stage', '-z'], fixture.root, gitEnvFor(fixture.root));
  const result = runDeflake(fixture);
  assert.notEqual(result.status, 0, result.out); assert.match(result.out, /unmerged or unsupported real-index entry/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  assert.equal(fs.existsSync(path.join(fixture.root, '.worktrees')), false, 'refused input never materializes execution source');
  assert.equal(sh('git', ['ls-files', '--stage', '-z'], fixture.root, gitEnvFor(fixture.root)), before);
});

test('R11g disk executable mode is captured and fenced despite caller core.filemode=false', (t) => {
  const fixture = makeDeflakeFixture(t, `
    ${PASSING_DEFLAKE_RUNNER}
    const executable = require('node:path').join(process.cwd(), 'owned-executable.sh');
    fs.writeFileSync(process.env.DEFLAKE_SEEN_MODE, String(fs.statSync(executable).mode & 0o777));
    if (process.env.DEFLAKE_MUTATE_MODE) fs.chmodSync(executable, 0o755);
  `);
  const executable = path.join(fixture.project, 'owned-executable.sh');
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n'); fs.chmodSync(executable, 0o755);
  sh('git', ['add', `${CTM_DIR}/owned-executable.sh`], fixture.root, gitEnvFor(fixture.root));
  sh('git', ['commit', '-qm', 'tracked executable fixture'], fixture.root, gitEnvFor(fixture.root));
  sh('git', ['config', 'core.filemode', 'false'], fixture.root, gitEnvFor(fixture.root));
  fs.chmodSync(executable, 0o644);
  const before = sh('git', ['ls-files', '--stage', '-z'], fixture.root, gitEnvFor(fixture.root));
  const seen = path.join(fixture.tmpRoot, 'mode');
  const stable = runDeflake(fixture, { DEFLAKE_SEEN_MODE: seen });
  assert.equal(stable.status, 0, stable.out);
  // Git's tree carries only the executable bit; the rest of a materialized mode is 0666 & ~umask,
  // and the nightly gate runs under umask 077 (tools/nightly-gate.sh), so 0644 on disk arrives as
  // 0600. The claim is about the executable bit: the index says 100755, the caller's disk says not.
  assert.equal(Number(fs.readFileSync(seen, 'utf8')) & 0o111, 0, 'snapshot must execute the caller\'s actual mode (not executable) rather than the old index mode (100755)');
  const changed = runDeflake(fixture, { DEFLAKE_SEEN_MODE: seen, DEFLAKE_MUTATE_MODE: '1' });
  assert.notEqual(changed.status, 0, changed.out); assert.match(changed.out, /source drift: snapshot tree changed/);
  assert.doesNotMatch(changed.out, /evidence string for quarantine\.json/);
  assert.equal(sh('git', ['ls-files', '--stage', '-z'], fixture.root, gitEnvFor(fixture.root)), before);
  assert.equal(sh('git', ['config', '--get', 'core.filemode'], fixture.root, gitEnvFor(fixture.root)).trim(), 'false');
});

// ---------------------------------------------------------------------------
// The frozen source owner's own production verb
// (`verify-node-attempt <recordPath> <resultPath>`), exercised through a REAL
// prepare + attempt in a private owned world -- the same helper path tools/deflake.sh
// runs, never a rewritten copy of the predicate. Nothing here fabricates a native
// close or deletes a live registry: the attempt is the owned synthetic producer, and
// every refusal is asserted on the verb's own fixed content-free category.
// ---------------------------------------------------------------------------

// runOwnedStrictAttempt and runFrozenVerb -- the owned strict attempt and the frozen-verb
// invoker the cases below drive -- are shared with the archive and snapshot-lifecycle siblings,
// so they live in tests/helpers/deflake-source-world.js.

test('strict lifecycle flags require positive false evidence through the frozen CLI', async (t) => {
  const { fixture, record, recordPath, frozen, runResult } = runOwnedStrictAttempt(t);
  const original = fs.readFileSync(runResult, 'utf8');
  const positive = runFrozenVerb(fixture, [frozen, 'verify-node-attempt', recordPath, runResult]);
  assert.equal(positive.status, 0, positive.out);
  try {
    for (const flag of ['terminalExitStall', 'exitHang']) {
      for (const [label, value] of [['missing', undefined], ['null', null], ['numeric zero', 0], ['string false', 'false']]) {
        await t.test(flag + ': ' + label, () => {
          const next = JSON.parse(original);
          if (value === undefined) delete next.tests[0].attempts[0][flag];
          else next.tests[0].attempts[0][flag] = value;
          fs.writeFileSync(runResult, JSON.stringify(next));
          const result = runFrozenVerb(fixture, [frozen, 'verify-node-attempt', recordPath, runResult]);
          assert.equal(result.status, 1, 'unknown lifecycle evidence cannot be accepted as false');
          assert.match(result.out, /strict Node attempt unverified: native outcome/);
        });
      }
    }
  } finally {
    fs.writeFileSync(runResult, original, { mode: 0o600 });
    const cleaned = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath]);
    assert.equal(cleaned.status, 0, cleaned.out);
    assert.throws(() => fs.lstatSync(record.snapshotRoot), { code: 'ENOENT' });
  }
});

test('R11g3: the frozen owner verifies a real attempt and refuses wrong-path, active, interrupted, unknown-closure and uncertain-terminal records', (t) => {
  const world = runOwnedStrictAttempt(t);
  const { fixture, record, recordPath, frozen, runResult } = world;
  const original = fs.readFileSync(recordPath, 'utf8');
  const write = (next) => fs.writeFileSync(recordPath, JSON.stringify(next, null, 2), { mode: 0o600 });
  const verb = (resultPath = runResult) => runFrozenVerb(fixture, [frozen, 'verify-node-attempt', recordPath, resultPath]);
  try {
    assert.equal(verb().status, 0, `a complete real attempt verifies: ${verb().out}`);
    // The measured artifactDigest recipe, recomputed here from the ORIGIN file at the
    // declared selected path: declared absolute path bytes, then the file's own bytes.
    const declared = path.resolve(record.snapshotRoot, record.selectedFile);
    const recipe = crypto.createHash('sha256').update(declared).update(fs.readFileSync(declared)).digest('hex');
    assert.equal(JSON.parse(fs.readFileSync(runResult, 'utf8')).artifactDigest, recipe, 'the receipt binds the declared selected path through the measured recipe');

    // The CURRENT producer's valid "was not interrupted" forms stay valid.
    write({ ...record, interrupted: false });
    assert.equal(verb().status, 0, 'an explicit false interruption is the original producer\'s own valid form');

    const cases = [
      // A later attempt's evidence exists, so the path handed to the verb is no longer
      // the LAST one: an earlier receipt is never accepted as this attempt's proof.
      ['an earlier evidence path', (next) => { next.evidence = [...next.evidence, { runLog: next.evidence[0].runLog, runResult: path.join(fixture.tmpRoot, 'later.json') }]; }, /strict Node attempt unverified: source attempt binding/],
      ['an active record', (next) => { next.active = true; }, /active, interrupted or unknown prior runner closure/],
      ['an interrupted record', (next) => { next.interrupted = true; }, /active, interrupted or unknown prior runner closure/],
      ['an unknown interruption fact', (next) => { next.interrupted = 'unknown'; }, /active, interrupted or unknown prior runner closure/],
      ['a non-DEAD closure', (next) => { next.closure = 'UNKNOWN'; }, /active, interrupted or unknown prior runner closure/],
      ['a non-zero terminal code', (next) => { next.terminal = { ...next.terminal, code: 1 }; }, /strict Node attempt unverified: source attempt binding/],
      ['an uncertain terminal code', (next) => { next.terminal = { code: null, signal: null, error: null }; }, /strict Node attempt unverified: source attempt binding/],
      ['a surviving terminal signal', (next) => { next.terminal = { ...next.terminal, signal: 'SIGTERM' }; }, /strict Node attempt unverified: source attempt binding/],
      ['a terminal error', (next) => { next.terminal = { ...next.terminal, error: 'controlled failure' }; }, /strict Node attempt unverified: source attempt binding/],
      ['an unprepared snapshot record', (next) => { next.state = 'preparing'; }, /strict Node attempt unverified: source attempt binding/],
      ['an unmaterialized snapshot record', (next) => { next.materialized = false; }, /strict Node attempt unverified: source attempt binding/],
    ];
    for (const [name, apply, expected] of cases) {
      const next = structuredClone(record);
      apply(next);
      write(next);
      const outcome = verb();
      assert.equal(outcome.status, 1, `${name} must be refused: ${outcome.out}`);
      assert.match(outcome.out, expected, name);
      assert.doesNotMatch(outcome.out, /deflake-snapshot-|\/private\/|\/var\/folders/, `${name}: a refusal never serializes a path`);
    }

    // A result path that is not the last attempt's own receipt is a different attempt.
    write(record);
    const foreign = runFrozenVerb(fixture, [frozen, 'verify-node-attempt', recordPath, path.join(fixture.tmpRoot, 'absent-result.json')]);
    assert.equal(foreign.status, 1, foreign.out);
    assert.match(foreign.out, /strict Node attempt unverified: source attempt binding/);
  } finally {
    // Restore the ORIGINAL valid record before this world's own cleanup, so no test
    // assertion can leave the campaign tree abandoned.
    fs.writeFileSync(recordPath, original, { mode: 0o600 });
    const cleaned = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath]);
    assert.equal(cleaned.status, 0, cleaned.out);
    assert.equal(fs.existsSync(record.snapshotRoot), false, 'the owned snapshot is released after the controls');
  }
});

test('R11g3: the frozen owner refuses receipt, native, raw, TAP and cleanup mutations of a verified attempt', (t) => {
  const world = runOwnedStrictAttempt(t);
  const { fixture, record, recordPath, frozen, runResult } = world;
  const original = fs.readFileSync(runResult, 'utf8');
  const attemptOf = (receipt) => receipt.tests[0].attempts[0];
  const rawPath = attemptOf(JSON.parse(original)).outputPath;
  const rawBytes = fs.readFileSync(rawPath);
  const restoreRaw = () => { fs.rmSync(rawPath, { recursive: true, force: true }); fs.writeFileSync(rawPath, rawBytes, { mode: 0o600 }); };
  const rewriteRaw = (bytes) => {
    fs.writeFileSync(rawPath, bytes);
    return { outputBytes: bytes.length, outputDigest: crypto.createHash('sha256').update(bytes).digest('hex') };
  };
  const mutate = (apply) => { const next = JSON.parse(original); apply(next); fs.writeFileSync(runResult, JSON.stringify(next, null, 2)); };
  const verb = () => runFrozenVerb(fixture, [frozen, 'verify-node-attempt', recordPath, runResult]);
  try {
    assert.equal(verb().status, 0, `a complete real attempt verifies: ${verb().out}`);
    const cases = [
      // receipt binding
      ['a tree that is not the frozen checkout tree', (receipt) => { receipt.tree = 'b'.repeat(40); }, 'receipt binding'],
      ['a selected file that is not the run subject', (receipt) => { receipt.tests[0].file = 'tests/other.test.js'; }, 'receipt binding'],
      ['an artifactDigest that is not the frozen recipe', (receipt) => { receipt.artifactDigest = 'c'.repeat(64); }, 'receipt binding'],
      ['a surviving flaky row', (receipt) => { receipt.flaky = [{ file: 'tests/sample.test.js' }]; }, 'receipt binding'],
      ['a surviving quarantined row', (receipt) => { receipt.quarantined = [{ file: 'tests/sample.test.js', test: 'x' }]; }, 'receipt binding'],
      ['a surviving skip row', (receipt) => { receipt.skips = [{ file: 'tests/sample.test.js', test: 'x' }]; }, 'receipt binding'],
      // native outcome
      ['a non-zero native row exit', (receipt) => { receipt.tests[0].exitCode = 1; }, 'native outcome'],
      ['a non-zero native attempt exit', (receipt) => { attemptOf(receipt).exitCode = 1; }, 'native outcome'],
      ['a cached row marker', (receipt) => { receipt.tests[0].cached = true; }, 'native outcome'],
      ['a cached attempt replay', (receipt) => { attemptOf(receipt).cached = true; }, 'native outcome'],
      ['a bundle member marker', (receipt) => { receipt.tests[0].bundle = { files: ['tests/sample.test.js'] }; }, 'native outcome'],
      ['a qualification marker', (receipt) => { attemptOf(receipt).qualification = { ok: true, reasons: [] }; }, 'native outcome'],
      ['a forced exit flag', (receipt) => { attemptOf(receipt).timedOut = true; }, 'native outcome'],
      ['an unrecorded post-test stall flag', (receipt) => { attemptOf(receipt).postTestStall = true; }, 'native outcome'],
      ['a terminal exit stall flag', (receipt) => { attemptOf(receipt).terminalExitStall = true; }, 'native outcome'],
      ['an exit-hang flag', (receipt) => { attemptOf(receipt).exitHang = true; }, 'native outcome'],
      ['a cancellation flag', (receipt) => { attemptOf(receipt).cancelled = true; }, 'native outcome'],
      ['an output-truncation flag', (receipt) => { attemptOf(receipt).outputTruncated = true; }, 'native outcome'],
      ['a surviving signal', (receipt) => { attemptOf(receipt).signal = 'SIGTERM'; }, 'native outcome'],
      ['an incomplete terminal summary', (receipt) => { attemptOf(receipt).terminalSummaryComplete = false; }, 'native outcome'],
      ['a retried native history', (receipt) => { const attempts = receipt.tests[0].attempts; attempts.push({ ...attempts[0], attempt: 2 }); }, 'native outcome'],
      ['a failed recorded row', (receipt) => { attemptOf(receipt).failed = [{ file: 'tests/sample.test.js', test: 'synthetic fixture case' }]; }, 'native outcome'],
      ['a quarantined recorded row', (receipt) => { attemptOf(receipt).quarantined = [{ file: 'tests/sample.test.js', test: 'synthetic fixture case' }]; }, 'native outcome'],
      ['a skipped recorded row', (receipt) => { attemptOf(receipt).skips = [{ id: 'synthetic fixture case', name: 'synthetic fixture case', reason: '', kind: 'SKIP' }]; }, 'native outcome'],
      ['no recorded rows', (receipt) => { attemptOf(receipt).records = []; }, 'native outcome'],
      ['a recorded row that is not healthy', (receipt) => { attemptOf(receipt).records = [{ name: 'synthetic fixture case', ok: false, skip: null, skipReason: '' }]; }, 'native outcome'],
      // raw output
      ['raw output that was never retained', () => { fs.rmSync(rawPath, { recursive: true, force: true }); }, 'raw output'],
      ['tampered raw output bytes', () => { restoreRaw(); fs.appendFileSync(rawPath, 'tampered\n'); }, 'raw output'],
      ['truncated raw output bytes', () => { restoreRaw(); fs.writeFileSync(rawPath, rawBytes.subarray(0, Math.max(1, Math.floor(rawBytes.length / 2)))); }, 'raw output'],
      ['a nonregular raw output leaf', () => { fs.rmSync(rawPath, { recursive: true, force: true }); fs.mkdirSync(rawPath); }, 'raw output'],
      ['a symlinked raw output leaf', () => {
        fs.rmSync(rawPath, { recursive: true, force: true });
        fs.writeFileSync(`${rawPath}.foreign`, rawBytes, { mode: 0o600 });
        fs.symlinkSync(`${rawPath}.foreign`, rawPath);
      }, 'raw output'],
      ['a raw digest that is not the retained bytes', (receipt) => { attemptOf(receipt).outputDigest = 'f'.repeat(64); }, 'raw output'],
      ['a raw byte count that is not the retained length', (receipt) => { const attempt = attemptOf(receipt); attempt.outputBytes = attempt.outputBytes + 1; }, 'raw output'],
      ['a zero raw byte count', (receipt) => { attemptOf(receipt).outputBytes = 0; }, 'raw output'],
      // TAP evidence
      ['structured rows that disagree with the raw TAP', (receipt) => { attemptOf(receipt).records = [{ name: 'forged healthy case', ok: true, skip: null, skipReason: '' }]; }, 'TAP evidence'],
      ['structured rows that claim a skip the raw TAP does not', (receipt) => { attemptOf(receipt).records = [{ name: 'synthetic fixture case', ok: true, skip: 'SKIP', skipReason: '' }]; }, 'native outcome'],
      ['a raw TAP that reports a failure', (receipt) => {
        const damaged = rewriteRaw(Buffer.from('TAP version 13\nnot ok 1 - synthetic fixture case\n1..1\n# tests 1\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n'));
        Object.assign(attemptOf(receipt), damaged);
      }, 'TAP evidence'],
      ['a raw TAP that skips its only case', (receipt) => {
        const damaged = rewriteRaw(Buffer.from('TAP version 13\nok 1 - synthetic fixture case # SKIP not here\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 1\n'));
        Object.assign(attemptOf(receipt), damaged);
      }, 'TAP evidence'],
      ['a raw TAP with no plan at all', (receipt) => {
        const damaged = rewriteRaw(Buffer.from('TAP version 13\nok 1 - synthetic fixture case\n'));
        Object.assign(attemptOf(receipt), damaged);
      }, 'TAP evidence'],
      // fixture cleanup
      ['a cleanup claim that was never proven', (receipt) => { attemptOf(receipt).cleanup.fixture.removed = false; }, 'fixture cleanup'],
      // These four are the shared native API's OWN cleanup proof (positiveCleanupProof);
      // the strict layer adds only removal/absolute-root/actual-absence on top of it.
      ['a fixture that reported its own failure', (receipt) => { attemptOf(receipt).cleanup.fixture.ok = false; }, 'native outcome'],
      ['an unsettled lease', (receipt) => { attemptOf(receipt).cleanup.lease.ok = false; }, 'native outcome'],
      ['a non-terminal cleanup', (receipt) => { attemptOf(receipt).cleanup.terminal = false; }, 'native outcome'],
      ['an unproven outer cleanup', (receipt) => { attemptOf(receipt).cleanup.ok = false; }, 'native outcome'],
      ['a retained fixture root', (receipt) => { attemptOf(receipt).cleanup.fixture.root = fixture.tmpRoot; }, 'fixture cleanup'],
      ['a fixture root that is not absolute', (receipt) => { attemptOf(receipt).cleanup.fixture.root = 'relative/fixture'; }, 'fixture cleanup'],
    ];
    for (const [name, apply, category] of cases) {
      restoreRaw();
      mutate(apply);
      const outcome = verb();
      assert.equal(outcome.status, 1, `${name} must be refused: ${outcome.out}`);
      assert.match(outcome.out, new RegExp(`strict Node attempt unverified: ${category}`), name);
      assert.doesNotMatch(outcome.out, /deflake-snapshot-|\/private\/|\/var\/folders/, `${name}: a refusal never serializes a path`);
    }
  } finally {
    restoreRaw();
    fs.writeFileSync(runResult, original, { mode: 0o600 });
    const cleaned = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath]);
    assert.equal(cleaned.status, 0, cleaned.out);
    assert.equal(fs.existsSync(record.snapshotRoot), false, 'the owned snapshot is released after the controls');
  }
});

// ---------------------------------------------------------------------------
// The completed-history capture
// series; local source retention prerequisite). The contract these cases pin down:
//
//   * seal performs its EXISTING snapshot/origin checks and the EXISTING
//     `history.sealNodeCampaign` validation/publication first, and only after those
//     succeed creates an EXCLUSIVE, DIRECT Git ref `refs/ctm-memda/deflake/<runId>` to
//     the existing `record.snapshotCommit` -- no-deref/create-only, so an occupied name
//     is never adopted, never overwritten and never deleted (not even when it already
//     resolves to that same commit, and not when it is a symbolic ref), and records
//     `historySourcePin = { kind: 'local-git-ref', ref, commit: record.snapshotCommit,
//     tree: record.sourceTree }` in the SAME existing atomic record write as
//     `historySeal`;
//   * cleanup verifies a sealed record's RECORDED pin -- exact direct ref, commit/tree
//     identity, the owning common Git dir, and full source-tree OBJECT availability --
//     before the Git removal and again before completion, so pin/tree IDs alone are
//     never mistaken for object availability, and a missing/replaced/unavailable pin
//     refuses with the ONE fixed content-free category below while the materialized
//     source is retained and nothing is falsely completed;
//   * a successful cleanup never deletes the pin, and a record with no recorded pin
//     (an old record) keeps exactly its previous cleanup semantics.
//   * a failure AFTER the ref exists never rolls the ref back: the record keeps its
//     original bytes (no seal, no pin), no completion is published and the materialized
//     source survives; and a pin that becomes unverifiable only AFTER the Git removal
//     still refuses the completion, with the cleaned state already durable and the
//     released source never recreated.
//
// These are Git/filesystem integration cases inside DISPOSABLE PRIVATE FIXTURE
// repositories created by makeDeflakeFixture. Nothing here expires a reflog, gc's or
// prunes this workspace or any shared repository: `git gc --prune=now` runs only inside
// a fixture root whose own teardown removes it, and the no-pin control claims nothing about
// any production or shared Git state.
// The snapshot-RETIREMENT half of this contract -- cleanup verifying a sealed record's
// recorded pin before the Git removal and again before completion, the no-pin control, and
// the pin that becomes unverifiable only AFTER the removal -- lives with its cases in
// tests-integration/deflake-source-snapshot-lifecycle.test.js, which owns worktree retirement.
// ---------------------------------------------------------------------------

// The fixed, content-free category a FAILED seal reports: an occupied pin name (direct or
// symbolic) is refused rather than adopted, never overwritten and never deleted.
const SOURCE_PIN_FAILED = 'campaign source retention failed';
// The record fields a seal publishes atomically. Compared as a whole, so "no seal, no pin
// and no completion pointer was published" is one assertion per case.
const SOURCE_PIN_RECORD_FIELDS = ['state', 'materialized', 'historyRoot', 'historySeal', 'historySourcePin', 'historyCompleted'];

function publicationFields(recordPath) {
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  return Object.fromEntries(SOURCE_PIN_RECORD_FIELDS.map((field) => [field, record[field]]));
}

// Fixture-only Git pruning: expire THIS private repository's reflogs, then prune its
// unreachable objects. Never run against this workspace or any shared repository.
function pruneFixtureRepository(fixture) {
  sh('git', ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'], fixture.root, gitEnvFor(fixture.root));
  sh('git', ['gc', '--prune=now', '--quiet'], fixture.root, gitEnvFor(fixture.root));
}

// The object store's own answer for one OID: its type, or null when it is unavailable.
// `git cat-file -t` is a pure read -- it can neither re-write nor re-derive a missing object.
// `sh` returns raw untrimmed stdout (tests/helpers/deflake-fixture.js), so every metadata-only
// read here is trimmed before it is compared or handed to a command as an argument.
function objectType(fixture, oid) {
  try { return sh('git', ['cat-file', '-t', oid], fixture.root, gitEnvFor(fixture.root)).trim(); } catch { return null; }
}

test('HA3-2b sealed source pin survives cleanup and fixture-only Git pruning', (t) => {
  const world = runOwnedCapturedWorld(t);
  const { fixture, recordPath, frozen } = world;
  const ref = sourcePinRef(world.record);
  const campaignRoot = deflakeCampaignRoot(fixture, world.record.runId);

  // (1) CAPTURE publishes no pin: no record field, no ref, and no trace of the ref name in
  // the capture metadata the archive already wrote (the pin is a SEAL-time fact).
  assert.equal(world.record.historySourcePin, undefined, 'a captured campaign records no source pin');
  assert.equal(world.record.historySeal, undefined, 'a captured campaign is not sealed');
  assert.equal(sourcePinIdentity(fixture, ref), null, 'a captured campaign occupies no source pin name');
  const captureBytes = fs.readFileSync(path.join(campaignRoot, 'attempts', '1', 'capture.json'), 'utf8');
  assert.equal(captureBytes.includes(SOURCE_PIN_REF_PREFIX), false, 'the capture descriptor never names the pin ref');

  // (2) SEAL publishes the pin and the existing seal in the SAME atomic record write.
  const { seal } = sealCapturedWorld(world);
  assert.equal(seal.status, 0, `seal-node-campaign must accept the one captured attempt: ${seal.out}`);
  const record = assertSealedSourcePin(world, 'sealed campaign');
  assert.equal(record.historySeal.digest, JSON.parse(seal.out).sealDigest, 'the recorded seal identity is the published one');
  assert.equal(objectType(fixture, ref), 'commit', 'the pin name resolves to a real commit object');
  assert.equal(sh('git', ['rev-parse', `${ref}^{commit}`], fixture.root, gitEnvFor(fixture.root)).trim(), record.snapshotCommit,
    'the pin names exactly the captured snapshot commit');
  // The claim session committed under Git's own lock and then released it: a successful claim
  // leaves the pin and NO lock file. (That the seal returned at all is the child-leak proof --
  // see the occupied-name cases.)
  assert.equal(fs.existsSync(`${sourcePinLeaf(record)}.lock`), false, 'a committed claim releases Git\'s own ref lock');

  // (3) CLEANUP releases the tree and never deletes the pin.
  const cleaned = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath]);
  assert.equal(cleaned.status, 0, `cleanup must complete a sealed campaign: ${cleaned.out}`);
  assert.equal(fs.existsSync(record.snapshotRoot), false, 'the materialized snapshot is really released');
  const completed = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(completed.historyCompleted.manifestPath, path.join(campaignRoot, 'completed.json'), 'the completion pointer is the archive own manifest');
  assert.deepEqual(sourcePinIdentity(fixture, ref), { oid: record.snapshotCommit, symref: null }, 'a successful cleanup never deletes the pin');

  // (4) FIXTURE-ONLY Git pruning cannot prune the pinned snapshot. The selected blob and one
  // further non-selected blob are read from the captured TREE, so this is about the tree's own
  // objects, never about a path that happens to still exist on disk.
  const selectedBlob = sh('git', ['rev-parse', `${record.sourceTree}:${record.selectedFile}`], fixture.root, gitEnvFor(fixture.root)).trim();
  assert.equal(selectedBlob, record.testBlob, 'the recorded selected blob is the tree entry for the selected test');
  const other = sh('git', ['ls-tree', '-r', '-z', record.sourceTree], fixture.root, gitEnvFor(fixture.root))
    .split('\0').filter(Boolean)
    .map((entry) => { const [meta, name] = entry.split('\t'); const [mode, type, oid] = meta.split(' '); return { mode, type, oid, name }; })
    .find((entry) => entry.type === 'blob' && entry.name !== record.selectedFile);
  assert.ok(other, 'the captured tree has at least one non-selected source blob');
  pruneFixtureRepository(fixture);
  for (const [label, oid, type] of [
    ['snapshot commit', record.snapshotCommit, 'commit'],
    ['captured source tree', record.sourceTree, 'tree'],
    ['selected source blob', selectedBlob, 'blob'],
    [`non-selected source blob ${other.name}`, other.oid, 'blob'],
  ]) {
    assert.equal(objectType(fixture, oid), type, `${label} still resolves after fixture-only pruning`);
  }
  assert.deepEqual(sourcePinIdentity(fixture, ref), { oid: record.snapshotCommit, symref: null }, 'the pin itself survives the pruning');

  // (5) The archive still reads as exactly what it is: a HISTORICAL observation.
  const { inspectCompletedCampaign } = requireCampaignHistory();
  const read = inspectCompletedCampaign(path.join(campaignRoot, 'completed.json'), { expectedDigest: completed.historyCompleted.manifestDigest });
  assert.equal(read.ok, true, `the settled archive still reads offline: ${JSON.stringify(read)}`);
  assert.equal(read.kind, 'CAPTURED_HISTORY', 'the reader reports a captured history, never a verdict');
  assert.equal(read.authority, 'historical-only');
  assert.equal(read.sourceTree, record.sourceTree);

  // (6) NO-PIN CONTROL in a second private fixture: with no pin, the SAME fixture-only pruning
  // really does make the unreferenced snapshot commit unreachable -- so (4) is the pin's doing
  // and not a harness artefact. This is a disposable fixture repository, not a claim about any
  // production, workspace or shared repository, and no production state is mutated or restored.
  const control = runOwnedCapturedCampaign(t);
  assert.equal(fs.existsSync(control.record.snapshotRoot), false, 'the control campaign released its snapshot');
  // Only this fixture's own pin name is removed; an OLD, pre-pin record simply has none.
  sh('git', ['update-ref', '--no-deref', '-d', sourcePinRef(control.record)], control.fixture.root, gitEnvFor(control.fixture.root));
  pruneFixtureRepository(control.fixture);
  assert.equal(objectType(control.fixture, control.record.snapshotCommit), null, 'with no pin the unreferenced snapshot commit is genuinely prunable');
  assert.equal(objectType(control.fixture, control.record.originHEAD), 'commit', 'the control pruning really ran: the repository reachable objects survive it');
});

test('HA3-2b seal refuses occupied direct and symbolic source pin names', (t) => {
  const cases = [
    ['a name occupied at a different commit', (fixture, record, ref) => sh('git', ['update-ref', ref, record.originHEAD], fixture.root, gitEnvFor(fixture.root))],
    ['a name occupied at the very same commit', (fixture, record, ref) => sh('git', ['update-ref', ref, record.snapshotCommit], fixture.root, gitEnvFor(fixture.root))],
    ['a name occupied by a symbolic ref to the fixture HEAD branch', (fixture, record, ref) => {
      const head = sh('git', ['symbolic-ref', 'HEAD'], fixture.root, gitEnvFor(fixture.root)).trim();
      sh('git', ['symbolic-ref', ref, head], fixture.root, gitEnvFor(fixture.root));
    }],
    ['a name occupied by a DANGLING symbolic ref', (fixture, record, ref) => {
      // The target does not resolve, so the name has no object to resolve to at all -- it is
      // still an occupied name, and it must refuse rather than be adopted or replaced.
      sh('git', ['symbolic-ref', ref, 'refs/heads/deflake-fixture-dangling-target'], fixture.root, gitEnvFor(fixture.root));
    }],
    ['a name occupied by a SELF-REFERENTIAL symbolic ref', (fixture, record, ref) => {
      // The name points at itself: it resolves to nothing either, and its identity is readable
      // only from the ref itself -- the shape a listing may refuse instead of reporting. It is
      // still an occupied name, so it refuses for exactly the same reason as the dangling case.
      sh('git', ['symbolic-ref', ref, ref], fixture.root, gitEnvFor(fixture.root));
    }],
  ];
  for (const [label, occupy] of cases) {
    const world = runOwnedCapturedWorld(t);
    const { fixture, recordPath, frozen } = world;
    const ref = sourcePinRef(world.record);
    const campaignRoot = deflakeCampaignRoot(fixture, world.record.runId);
    const captureBytes = fs.readFileSync(path.join(campaignRoot, 'attempts', '1', 'capture.json'));
    const before = publicationFields(recordPath);
    occupy(fixture, world.record, ref);
    const occupied = sourcePinIdentity(fixture, ref);
    assert.ok(occupied, `${label}: the occupied name really exists before the seal`);
    const leaf = sourcePinLeaf(world.record);
    const leafBytes = fs.readFileSync(leaf);

    const seal = runFrozenVerb(fixture, [frozen, 'seal-node-campaign', recordPath, '1']);
    assert.notEqual(seal.status, 0, `${label}: an occupied source pin name must refuse the seal: ${seal.out}`);
    assert.match(seal.out, new RegExp(SOURCE_PIN_FAILED), `${label}: the refusal reports the one fixed content-free category`);

    // NO ADOPTION: the occupied name keeps its own identity and its own bytes. It is never
    // rewritten to the snapshot commit, never re-created and never deleted -- not even when it
    // already resolves to the very commit the pin would have named, and not when it is symbolic.
    assert.deepEqual(sourcePinIdentity(fixture, ref), occupied, `${label}: the occupied ref keeps its own identity`);
    assert.equal(fs.readFileSync(leaf).equals(leafBytes), true, `${label}: the occupied ref leaf keeps its own bytes`);

    // NO PARTIAL PUBLICATION: neither the seal nor the pin reaches the record, no completion
    // pointer appears, and the published capture bytes and the materialized source survive.
    assert.deepEqual(publicationFields(recordPath), before, `${label}: a refused seal publishes no seal, pin or completion on the record`);
    assert.equal(fs.existsSync(path.join(campaignRoot, 'completed.json')), false, `${label}: a refused seal publishes no completion marker`);
    assert.equal(fs.readFileSync(path.join(campaignRoot, 'attempts', '1', 'capture.json')).equals(captureBytes), true, `${label}: the published capture bytes are never deleted`);
    assert.equal(fs.existsSync(world.record.snapshotRoot), true, `${label}: the materialized source survives the refusal`);
    const held = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.equal(held.state, 'prepared', `${label}: the record still describes a prepared campaign`);
    assert.equal(held.materialized, true, `${label}: the record still describes a materialized tree`);
    // NO LOCK RESIDUE: the aborted claim released Git's own ref lock. (That the seal RETURNED at
    // all is the child-leak proof: the synchronous API runs one child process, and a live child
    // keeps its process's event loop alive, so a leaked claim child could never have returned.)
    assert.equal(fs.existsSync(`${sourcePinLeaf(world.record)}.lock`), false, `${label}: the refused claim leaves no ref lock behind`);
  }
});

// The fixture repository's OWN `reference-transaction` hook, at Git's default `$GIT_DIR/hooks`
// location -- exactly what a developer repository may carry. Git runs it in the `prepared` state,
// i.e. AFTER this ref was locked on disk and BEFORE any commit, which is the barrier the two
// cases below need: a real Git lifecycle point, not a sleep, not a timer, and not a production
// test knob. The claim spawn deliberately does not override core.hooksPath, so this hook runs.
function installReferenceTransactionHook(fixture, body) {
  const hook = path.join(fixture.root, '.git', 'hooks', 'reference-transaction');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(hook, 0o755);
}

test('HA3-2b a reference-transaction hook that declines aborts the claim with no commit and no residue', (t) => {
  const world = runOwnedCapturedWorld(t);
  const { fixture, recordPath, frozen } = world;
  const ref = sourcePinRef(world.record);
  const campaignRoot = deflakeCampaignRoot(fixture, world.record.runId);
  const captureBytes = fs.readFileSync(path.join(campaignRoot, 'attempts', '1', 'capture.json'));
  const before = publicationFields(recordPath);
  const barrier = path.join(fixture.tmpRoot, 'declined-prepared');
  // DETERMINISTIC cancellation regression: no sleep, no wall-clock deadline. The barrier is
  // Git's OWN `prepared` state -- `git-hooks(5)` runs this hook after the ref was locked on
  // disk and before the claim can send `commit`, and a non-zero exit aborts the transaction.
  // The hook first records a fixture signal proving it really reached `prepared` WITH the
  // claim's own ref lock already present (so the refusal below cannot be satisfied by "Git
  // never got that far"), then declines. The claim must fail closed: never fall back to a write
  // the repository's own policy just refused, never commit, and never leave a lock or a child.
  installReferenceTransactionHook(fixture, [
    '[ "$1" = "prepared" ] || exit 0',
    `[ -f "${sourcePinLeaf(world.record)}.lock" ] || exit 7`,
    `: > "${barrier}"`,
    'exit 1',
  ].join('\n'));

  const seal = runFrozenVerb(fixture, [frozen, 'seal-node-campaign', recordPath, '1']);
  assert.equal(fs.existsSync(barrier), true, 'the hook really reached Git\'s locked `prepared` state for this ref');
  assert.notEqual(seal.status, 0, `a declined pin claim must refuse the seal: ${seal.out}`);
  assert.match(seal.out, new RegExp(SOURCE_PIN_FAILED), 'the refusal reports the one fixed content-free category');
  // NO PREMATURE COMMIT and NO ADOPTION: the name was never created, so nothing was committed
  // ahead of the probes, and no occupied name was overwritten, deleted or rolled back.
  assert.equal(sourcePinIdentity(fixture, ref), null, 'a refused claim creates no pin name');
  // NO GRACEFUL-ABORT RESIDUE: Git aborted its own transaction, so its ref lock is released and
  // no lock file survives. The synchronous seal RETURNING is itself the child-reap proof -- one
  // child process backs this call and a live child keeps its parent's event loop alive, so a
  // leaked claim child could never have returned.
  assert.equal(fs.existsSync(`${sourcePinLeaf(world.record)}.lock`), false, 'a refused claim leaves no ref lock behind');
  assert.deepEqual(publicationFields(recordPath), before, 'a refused seal publishes no seal, pin or completion on the record');
  assert.equal(fs.existsSync(path.join(campaignRoot, 'completed.json')), false, 'a refused seal publishes no completion marker');
  assert.equal(fs.readFileSync(path.join(campaignRoot, 'attempts', '1', 'capture.json')).equals(captureBytes), true, 'the published capture bytes are never deleted');
  assert.equal(fs.existsSync(world.record.snapshotRoot), true, 'the materialized source survives the refusal');
  const held = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(held.state, 'prepared', 'the record still describes a prepared campaign');
  assert.equal(held.materialized, true, 'the record still describes a materialized tree');
});

test('HA3-2b a competing writer inside the prepared phase cannot take the pin name', (t) => {
  const world = runOwnedCapturedWorld(t);
  const { fixture, recordPath, frozen } = world;
  const ref = sourcePinRef(world.record);
  const marker = path.join(fixture.tmpRoot, 'competing-write');
  // The barrier IS Git's `prepared` state: this hook runs while the claim's own transaction holds
  // the ref lock and BEFORE that claim sends `commit`, so the competing write is attempted inside
  // the locked window rather than before it. The hook declines nothing (exit 0), so the claim
  // proceeds -- and must still win the name; the competitor's own exit status is the evidence.
  // The guard variable is set for that one Git invocation only, so the competitor's own hook
  // invocation cannot re-enter this body.
  installReferenceTransactionHook(fixture, [
    '[ "$1" = "prepared" ] || exit 0',
    '[ -n "$DEFLAKE_HA3_COMPETING_GUARD" ] && exit 0',
    // The barrier is real only if this ref's own lock file exists RIGHT NOW: `prepared` is the
    // locked state (git-hooks(5)), and declining here would abort the claim and fail the seal
    // below rather than silently testing an unlocked window.
    `[ -f "${sourcePinLeaf(world.record)}.lock" ] || exit 7`,
    `DEFLAKE_HA3_COMPETING_GUARD=1 git -C "${fixture.root}" update-ref "${ref}" "${world.record.originHEAD}" > "${marker}.out" 2>&1`,
    `echo $? > "${marker}.status"`,
    'exit 0',
  ].join('\n'));

  const seal = runFrozenVerb(fixture, [frozen, 'seal-node-campaign', recordPath, '1']);
  assert.equal(seal.status, 0, `the claim must win a name it had already locked: ${seal.out}`);
  const record = assertSealedSourcePin(world, 'competing writer');
  // The competitor really ran (its marker exists) and really lost: Git's own lock, held by the
  // claim's prepared transaction, is the only reason its write could not land.
  assert.equal(fs.readFileSync(`${marker}.status`, 'utf8').trim() === '0', false,
    'a competing writer cannot take a name this claim had already locked');
  assert.deepEqual(sourcePinIdentity(fixture, ref), { oid: record.snapshotCommit, symref: null },
    'the pin is still the claim\'s own DIRECT ref at the captured commit');
  assert.equal(fs.existsSync(`${sourcePinLeaf(record)}.lock`), false, 'the committed claim releases Git\'s own ref lock');
});

test('HA3-2b cleanup refuses an unavailable non-selected source object', (t) => {
  // A fixture-only UNTRACKED file is written BEFORE the snapshot is prepared, so its blob is
  // part of the captured source tree but is NOT protected by originHEAD: the pin is the only
  // thing that could keep it alive. The sequence below is the existing local owned-world
  // sequence (runOwnedStrictAttempt), only with that one extra fixture file in place before
  // `prepare`, because no existing helper accepts a pre-prepare hook.
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const project = CTM_DIR;
  fs.mkdirSync(path.join(fixture.root, project, 'tests', '.deflake'), { recursive: true });
  const collateral = path.join(fixture.root, 'fixture-only-collateral.js');
  const collateralBytes = Buffer.from(`module.exports = 'fixture-only collateral ${crypto.randomUUID()}';\n`);
  fs.writeFileSync(collateral, collateralBytes, { mode: 0o600 });

  const recordPath = sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, project, 'tests/sample.test.js', 'sample', fixture.stamp, OWNER_PID], fixture.root, fixture.env).trim();
  const prepared = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const frozen = path.join(prepared.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
  const runLog = path.join(fixture.tmpRoot, 'owned-attempt.log');
  const runResult = path.join(fixture.tmpRoot, 'owned-attempt.json');
  const quarantine = path.join(fixture.tmpRoot, 'owned-strict-quarantine.json');
  fs.writeFileSync(quarantine, '{"entries":[]}\n');
  sh('node', [frozen, 'attempt', recordPath, runLog, runResult, quarantine, 'node', 'bin/run-test-suite.js', 'tests/sample.test.js', '--no-cache'], fixture.root, {
    ...fixture.env,
    CTM_TEST_RERUN_FAILED_ONCE: '0', MEMDA_TEST_FILE_ATTEMPTS: '1',
    CTM_TEST_QUARANTINE_PATH: quarantine, MEMDA_TEST_QUARANTINE_PATH: quarantine,
    CTM_TEST_RESULT_PATH: runResult, MEMDA_TEST_RESULT_PATH: runResult,
  });
  const captured = runFrozenVerb(fixture, [frozen, 'capture-node-attempt', recordPath, runResult]);
  assert.equal(captured.status, 0, `capture must accept the real attempt: ${captured.out}`);
  const seal = runFrozenVerb(fixture, [frozen, 'seal-node-campaign', recordPath, '1']);
  assert.equal(seal.status, 0, `seal must accept the one capture: ${seal.out}`);
  const record = assertSealedSourcePin({ fixture, recordPath }, 'collateral campaign');

  // The collateral blob is IN the captured tree and NOT in originHEAD, so nothing but the pin
  // keeps it reachable.
  const collateralOid = sh('git', ['rev-parse', `${record.sourceTree}:fixture-only-collateral.js`], fixture.root, gitEnvFor(fixture.root)).trim();
  assert.equal(collateralOid, sh('git', ['hash-object', '--', collateral], fixture.root, gitEnvFor(fixture.root)).trim(), 'the tree entry is the fixture file own blob');
  assert.equal(sh('git', ['cat-file', 'blob', collateralOid], fixture.root, gitEnvFor(fixture.root)), collateralBytes.toString('utf8'), 'the captured collateral object holds the fixture bytes');
  assert.throws(() => sh('git', ['rev-parse', `${record.originHEAD}:fixture-only-collateral.js`], fixture.root, gitEnvFor(fixture.root)),
    'the collateral blob is not protected by originHEAD');

  // Remove ONLY that resolved loose object from this fixture's own object store, so the pin's
  // ref/commit/tree identities all still resolve while one non-selected tree object does not:
  // IDs alone must never be mistaken for full-tree object availability.
  const looseObject = path.join(record.commonGitDir, 'objects', collateralOid.slice(0, 2), collateralOid.slice(2));
  assert.equal(fs.existsSync(looseObject), true, 'the collateral object is a loose object in this fixture own store');
  fs.rmSync(looseObject);
  assert.equal(objectType(fixture, collateralOid), null, 'the collateral object is really unavailable');

  const refused = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath]);
  assert.notEqual(refused.status, 0, `an unavailable non-selected source object must refuse the cleanup: ${refused.out}`);
  assert.match(refused.out, new RegExp(SOURCE_PIN_UNVERIFIED), 'the refusal reports the one fixed content-free category');
  assert.equal(fs.existsSync(record.snapshotRoot), true, 'the materialized source is retained');
  const held = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(held.state, 'prepared', 'the record is not falsely cleaned');
  assert.equal(held.materialized, true, 'the record still describes a materialized tree');
  assert.equal(held.historyCompleted, undefined, 'a refused cleanup publishes no completion pointer');
  assert.equal(fs.existsSync(path.join(deflakeCampaignRoot(fixture, record.runId), 'completed.json')), false, 'a refused cleanup publishes no completion marker');

  // Restore the exact bytes through the object store's own writer and prove the identity returns.
  const restoredOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: fixture.root, env: { ...sanitizedGitEnv(), ...gitEnvFor(fixture.root) }, input: collateralBytes, encoding: 'utf8',
  }).trim();
  assert.equal(restoredOid, collateralOid, 'the restored bytes hash to the same object');
  assert.equal(objectType(fixture, collateralOid), 'blob', 'the restored object is available again');

  const cleaned = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath]);
  assert.equal(cleaned.status, 0, `the restored world cleans up: ${cleaned.out}`);
  assert.equal(fs.existsSync(record.snapshotRoot), false, 'the restored world releases its snapshot');
});

test('HA3-2b seal retains its ref and archive residue when the source-record write fails', (t) => {
  const world = runOwnedCapturedWorld(t);
  const { fixture, recordPath, frozen } = world;
  const ref = sourcePinRef(world.record);
  const campaignRoot = deflakeCampaignRoot(fixture, world.record.runId);
  const recordBytes = fs.readFileSync(recordPath);

  // A CHILD-ONLY fault: the frozen owner's OWN record publication fails, for the exact source
  // record path only, after the exclusive pin ref already exists. Nothing on the host is
  // mutated, and no other publication (capture.json, seal.json, the archive levels) is touched.
  const preload = path.join(fixture.tmpRoot, 'fault-source-record-rename.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const renameSync = fs.renameSync;
    const target = ${JSON.stringify(recordPath)};
    fs.renameSync = (from, to) => {
      if (to === target) throw Object.assign(new Error('injected source-record rename failure'), { code: 'EIO' });
      return renameSync(from, to);
    };
  `);
  const seal = runFrozenVerb(fixture, [frozen, 'seal-node-campaign', recordPath, '1'],
    { NODE_OPTIONS: `${fixture.env.NODE_OPTIONS || ''} --require=${preload}`.trim() });

  assert.notEqual(seal.status, 0, `a failed record publication must never report success: ${seal.out}`);
  // The RAW source-record I/O failure is the current behavior of that path: it is reported as
  // itself, never rewritten into one of the two fixed source-retention categories.
  assert.match(seal.out, /injected source-record rename failure/, 'the raw record I/O failure is reported');
  assert.doesNotMatch(seal.out, new RegExp(`${SOURCE_PIN_UNVERIFIED}|${SOURCE_PIN_FAILED}`), 'the raw record I/O failure is not relabelled');

  // NO ROLLBACK: the already-created pin ref keeps its identity and its bytes, and still names
  // the captured snapshot commit.
  assert.deepEqual(sourcePinIdentity(fixture, ref), { oid: world.record.snapshotCommit, symref: null }, 'the created pin is retained, never rolled back');
  const leaf = sourcePinLeaf(world.record);
  assert.equal(fs.readFileSync(leaf, 'utf8').trim(), world.record.snapshotCommit, 'the retained pin leaf is still the direct snapshot commit');

  // The ORIGINAL record was never replaced: it still carries no published seal, pin or
  // completion, and it still describes the materialized campaign it started as.
  assert.equal(fs.readFileSync(recordPath).equals(recordBytes), true, 'a failed record publication leaves the original record bytes exactly');
  const held = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(held.historySeal, undefined, 'the original record carries no seal');
  assert.equal(held.historySourcePin, undefined, 'the original record carries no pin');
  assert.equal(held.historyCompleted, undefined, 'the original record carries no completion pointer');
  assert.equal(held.state, 'prepared', 'the original record still describes a prepared campaign');
  assert.equal(held.materialized, true, 'the original record still describes a materialized tree');

  // The already-published archive marker and capture survive as residue, no completion is
  // published, and the materialized source is retained.
  assert.equal(fs.existsSync(path.join(campaignRoot, 'seal.json')), true, 'the already-published seal marker is retained as residue');
  assert.equal(fs.existsSync(path.join(campaignRoot, 'attempts', '1', 'capture.json')), true, 'the published capture is retained');
  assert.equal(fs.existsSync(path.join(campaignRoot, 'completed.json')), false, 'a failed publication completes nothing');
  assert.equal(fs.existsSync(world.record.snapshotRoot), true, 'the materialized source survives the failed publication');
});

// The metadata-bound archive leaf reads moved to its sibling
// tests-integration/deflake-source-archive.test.js: the same logical archive-source
// reader boundary, and the archive suite had the headroom for it. Every test name,
// assertion and fixture behaviour is preserved there verbatim.
// The donation/retirement cleanup cases likewise moved to
// tests-integration/deflake-source-snapshot-lifecycle.test.js, which owns worktree retirement.

function makeLinkedDependencyFixture(t, runnerSource = PASSING_DEFLAKE_RUNNER) {
  const fixture = makeDeflakeFixture(t, runnerSource);
  const modules = path.join(fixture.project, 'node_modules');
  if (fs.lstatSync(modules, { throwIfNoEntry: false })) fs.unlinkSync(modules);
  const installedModules = path.join(fixture.tmpRoot, 'ctm-relay', 'node_modules');
  const target = path.join(fixture.tmpRoot, 'dependency');
  const installed = path.join(target, 'package.json');
  fs.mkdirSync(path.join(installedModules, '@memda'), { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(installed, JSON.stringify({ name: '@memda/relay-runtime', version: '0.1.0' }));
  fs.symlinkSync(target, path.join(installedModules, '@memda', 'relay-runtime'));
  fs.symlinkSync(installedModules, modules);
  // Every reference below to the dependency's target lock key is written through a bracket-notation
  // assignment, not nested as an object-literal property VALUE: the export's own path-literal
  // rewrite (the export path-literal pass) only rewrites a repo-root-shaped string literal in
  // specific syntactic positions (a plain assignment RHS, a computed-member key) -- never one nested
  // as an object-literal VALUE, even when that object literal is itself an assignment's RHS. The
  // dependency spec, the lock's `resolved` field and the lock's own target-package key all name the
  // SAME synthetic path, and the refusal test below mutates that key through
  // `lock.packages['../packages/shared/relay-runtime']` (already a bracket form) -- so every site here has to
  // use the form the export actually rewrites, or the export changes only some of the identical
  // literals and the fixture's own lock stops agreeing with the mutation about which key names the
  // dependency's target record (confirmed directly against the export transform's real
  // rewrite: an object-literal `resolved: '../packages/shared/relay-runtime'` value is left unrewritten while
  // a `lock.packages['../packages/shared/relay-runtime'] = {...}` assignment target is rewritten to
  // '../packages/shared/relay-runtime').
  const dependencies = {};
  dependencies['@memda/relay-runtime'] = 'file:../packages/shared/relay-runtime';
  fs.writeFileSync(path.join(fixture.project, 'package.json'), JSON.stringify({ dependencies }));
  const lockFile = path.join(fixture.project, 'package-lock.json');
  const lock = { lockfileVersion: 3, packages: {} };
  lock.packages[''] = { dependencies };
  lock.packages['node_modules/@memda/relay-runtime'] = { link: true };
  lock.packages['node_modules/@memda/relay-runtime'].resolved = '../packages/shared/relay-runtime';
  lock.packages['../packages/shared/relay-runtime'] = { version: '0.1.0' };
  fs.writeFileSync(lockFile, JSON.stringify(lock));
  return { fixture, installed, lock, lockFile };
}

test('R11g npm linked dependencies qualify with the target lock record version and installed manifest digest', (t) => {
  const { fixture, installed } = makeLinkedDependencyFixture(t, `${PASSING_DEFLAKE_RUNNER}
    fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
  `);
  const attempts = path.join(fixture.tmpRoot, 'attempts');
  const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts });
  assert.equal(result.status, 0, result.out);
  assert.equal(fs.readFileSync(attempts, 'utf8'), 'attempt\n', 'the valid linked installation reaches the runner');
  const log = fs.readFileSync(path.join(fixture.project, 'tests', '.deflake', `sample-${fixture.stamp}.log`), 'utf8');
  const sourceLine = log.match(/^SOURCE: (.+)$/m)?.[1];
  assert.ok(sourceLine, log);
  const source = JSON.parse(sourceLine);
  const installation = source.installations.find((row) => row.sub === CTM_DIR);
  assert.deepEqual(installation.packages, [{ name: '@memda/relay-runtime', version: '0.1.0',
    installedManifestSha256: crypto.createHash('sha256').update(fs.readFileSync(installed)).digest('hex') }]);
});

test('R11g npm linked dependencies refuse missing target records, missing versions and mismatched versions before any attempt', (t) => {
  for (const invalid of ['missing target', 'missing version', 'mismatched version']) {
    const { fixture, lock, lockFile } = makeLinkedDependencyFixture(t, `${PASSING_DEFLAKE_RUNNER}
      fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
    `);
    if (invalid === 'missing target') delete lock.packages['../packages/shared/relay-runtime'];
    else lock.packages['../packages/shared/relay-runtime'] = invalid === 'missing version' ? {} : { version: '0.2.0' };
    fs.writeFileSync(lockFile, JSON.stringify(lock));
    const attempts = path.join(fixture.tmpRoot, 'attempts');
    const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts });
    assert.notEqual(result.status, 0, `${invalid}: ${result.out}`);
    assert.match(result.out, /declared\/installed dependency manifest mismatch/);
    assert.equal(fs.existsSync(attempts), false, `${invalid}: qualification refuses before the runner`);
    assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  }
});

test('R11g npm linked dependency version and same-version manifest drift stop before another repetition', (t) => {
  for (const mutation of ['version', 'description']) {
    const { fixture, installed } = makeLinkedDependencyFixture(t, `${PASSING_DEFLAKE_RUNNER}
      fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
      const manifest = JSON.parse(fs.readFileSync(process.env.DEFLAKE_INSTALLED_MANIFEST, 'utf8'));
      manifest[${JSON.stringify(mutation)}] = ${JSON.stringify(mutation === 'version' ? '0.2.0' : 'changed manifest bytes')};
      fs.writeFileSync(process.env.DEFLAKE_INSTALLED_MANIFEST, JSON.stringify(manifest));
    `);
    fixture.args[2] = '2';
    const attempts = path.join(fixture.tmpRoot, 'attempts');
    const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts, DEFLAKE_INSTALLED_MANIFEST: installed });
    assert.notEqual(result.status, 0, result.out);
    assert.match(result.out, mutation === 'version' ? /declared\/installed dependency manifest mismatch/
      : /source drift: .*runtime\/dependency provenance changed/);
    assert.equal(fs.readFileSync(attempts, 'utf8'), 'attempt\n', 'linked installation drift stops before another repetition');
    assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  }
});

// The borrowed installation's own npm bookkeeping lock is NOT source provenance.
// Every checkout's `<project>/node_modules` is a symlink into the one shared install, and npm
// REWRITES `<realpath>/node_modules/.package-lock.json` on any install/ci/prune/dedupe run
// anywhere in that checkout -- including a concurrent session's. Digesting it meant an unrelated
// npm run read as `source drift: snapshot runtime/dependency provenance changed` and blocked the
// campaign, which is the intermittent red this case pins: the campaign's own tested source is
// unchanged (its tree hash matched), so nothing the campaign ran can be inferred from it. What
// stays is the provenance that really belongs to the tested source -- the runtime itself, the
// tree's own `package.json`/`package-lock.json` digests, and each declared dependency's installed
// manifest digest.
test('R11g: a borrowed installation whose npm bookkeeping lock is rewritten mid-campaign is not source drift', (t) => {
  const { fixture } = makeLinkedDependencyFixture(t, `${PASSING_DEFLAKE_RUNNER}
    fs.writeFileSync(process.env.DEFLAKE_BORROWED_LOCK, '{"lockfileVersion":3,"packages":{"touched":{"version":"1.0.0"}}}\\n');
    fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
  `);
  // Fixture-owned, never the shared checkout: this case may rewrite the hidden lock exactly as a
  // concurrent `npm install` in another worktree would, without touching any real install. The
  // directory is resolved THROUGH the fixture's own borrowed `node_modules` link -- the same
  // `realpath` the snapshot's `toolchain()` takes -- so the case names no layout literal and cannot
  // drift from what is actually digested.
  const borrowedModules = fs.realpathSync(path.join(fixture.project, 'node_modules'));
  const borrowedLock = path.join(borrowedModules, '.package-lock.json');
  fs.writeFileSync(borrowedLock, '{"lockfileVersion":3,"packages":{}}\n');
  assert.equal(fs.lstatSync(path.join(fixture.project, 'node_modules')).isSymbolicLink(), true,
    'the borrowed installation is reached through the fixture link, never a real install');
  // Two repetitions: the first rewrites the borrowed lock, so the check BETWEEN them is the one
  // that used to block. A single repetition would only reach the final check.
  fixture.args[2] = '2';
  const attempts = path.join(fixture.tmpRoot, 'attempts');
  const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts, DEFLAKE_BORROWED_LOCK: borrowedLock });
  assert.equal(result.status, 0, result.out);
  assert.equal(fs.readFileSync(attempts, 'utf8'), 'attempt\nattempt\n', 'both repetitions still run: a borrowed npm lock is not source evidence');
  assert.doesNotMatch(result.out, /source drift/);
  assert.match(result.out, /0\/2 failed/);
});
