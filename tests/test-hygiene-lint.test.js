'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { binDirName } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
const LINT_BIN = path.join(REPO_ROOT, 'tools', 'test-hygiene-lint.js');
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'hygiene');
// This tree's OWN script directory: `tools/` in the tools checkout, `tools/` in the OSS export -- the
// export-layout gate phase runs THIS file there. tools/dynamic-require-lint.js --root scans
// tools/test-impact-graph.js's DEFAULT_ROOTS, which the export re-spells to the export's own directory
// names, so a fixture written under a hardcoded `tools/` is never scanned there (the lint then
// finds no dynamic site at all, exits 0, and the "an undeclared site fails" assertion below is what
// reports it). The repo's bin-dir PROBE answers it, exactly as every other test does -- never a
// literal the export has to rewrite.
const SCRIPT_DIR = binDirName(__dirname);

// Every scratch tree is registered here and removed by the file-level `after()` hook below: the host
// TMPDIR has no sweep, and each scratch tree is driven only by synchronous child lints.
const scratchDirs = [];

test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempProject() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-lint-'));
  scratchDirs.push(tmpRoot);
  const tierDir = path.join(tmpRoot, 'hygiene-fixtures');
  fs.mkdirSync(tierDir, { recursive: true });
  for (const name of fs.readdirSync(FIXTURES_DIR)) {
    fs.copyFileSync(path.join(FIXTURES_DIR, name), path.join(tierDir, name));
  }
  const lintDir = path.join(tmpRoot, 'lint');
  fs.mkdirSync(lintDir, { recursive: true });
  const configPath = path.join(lintDir, 'test-hygiene.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    tiers: ['hygiene-fixtures'],
    rules: ['H-3', 'H-4', 'H-5', 'H-6', 'H-7', 'H-8'],
    baselinePath: 'test-hygiene-baseline.json',
    whitelist: [],
  }));
  return { tmpRoot, configPath, baselinePath: path.join(lintDir, 'test-hygiene-baseline.json') };
}

function run(args) {
  return spawnSync(process.execPath, [LINT_BIN, ...args], { encoding: 'utf8' });
}

test('each hygiene rule fires on exactly its fixture, not on clean', () => {
  const { configPath, baselinePath } = makeTempProject();
  const initResult = run(['--config', configPath, '--init-baseline']);
  assert.equal(initResult.status, 0, initResult.stderr);
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));

  const expected = {
    'H-3': 'h3-random-port.test.js',
    'H-4': 'h4-initdb-per-test.test.js',
    'H-5': 'h5-pure-source-lint.test.js',
    'H-6': 'h6-out-of-repo.test.js',
    'H-7': 'h7-in-tree-write.test.js',
    'H-8': 'h8-listen-zero.test.js',
  };

  for (const [rule, fixtureFile] of Object.entries(expected)) {
    const entries = baseline[rule] || [];
    assert.ok(
      entries.some((e) => e.startsWith(`hygiene-fixtures/${fixtureFile}#`)),
      `${rule} should fire on ${fixtureFile}, got: ${JSON.stringify(entries)}`,
    );
    assert.ok(
      !entries.some((e) => e.startsWith('hygiene-fixtures/clean.test.js#')),
      `${rule} should not fire on clean.test.js`,
    );
  }

  // H-7 exemptions: os.tmpdir()/mkdtempSync()-derived paths, and the pattern
  // appearing only inside a masked comment/string.
  const h7Entries = baseline['H-7'] || [];
  assert.ok(
    !h7Entries.some((e) => e.startsWith('hygiene-fixtures/h7-tmpdir-ok.test.js#')),
    `should not fire on h7-tmpdir-ok.test.js (os.tmpdir()-derived path), got: ${JSON.stringify(h7Entries)}`,
  );
  assert.ok(
    !h7Entries.some((e) => e.startsWith('hygiene-fixtures/h7-masked-comment.test.js#')),
    `should not fire when the pattern only appears in a comment/string, got: ${JSON.stringify(h7Entries)}`,
  );

  // H-8 exemption: the file reads server.address() back, and the
  // masked-comment case.
  const h8Entries = baseline['H-8'] || [];
  assert.ok(
    !h8Entries.some((e) => e.startsWith('hygiene-fixtures/h8-listen-zero-address-ok.test.js#')),
    `should not fire when the file reads .address() back, got: ${JSON.stringify(h8Entries)}`,
  );
  assert.ok(
    !h8Entries.some((e) => e.startsWith('hygiene-fixtures/h8-masked-comment.test.js#')),
    `should not fire when the pattern only appears in a comment/string, got: ${JSON.stringify(h8Entries)}`,
  );
});

test('--init-baseline then a clean pass', () => {
  const { configPath } = makeTempProject();
  const initResult = run(['--config', configPath, '--init-baseline']);
  assert.equal(initResult.status, 0, initResult.stderr);
  const checkResult = run(['--config', configPath]);
  assert.equal(checkResult.status, 0, checkResult.stderr);
  assert.match(checkResult.stdout, /ok \(\d+ baselined violation\(s\), 0 new\)/);
});

test('retired H-1/H-2 are gone: an unknown rule in config is ignored, timing fixtures raise nothing', () => {
  const lint = require('../tools/test-hygiene-lint');
  assert.equal(lint.checkH1, undefined);
  assert.equal(lint.checkH2, undefined);
  const { configPath, baselinePath } = makeTempProject();
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, rules: ['H-1', 'H-2', ...config.rules] }));
  const initResult = run(['--config', configPath, '--init-baseline']);
  assert.equal(initResult.status, 0, initResult.stderr);
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.deepEqual(baseline['H-1'], []);
  assert.deepEqual(baseline['H-2'], []);
});

test('--update-baseline refuses to add a new violation', () => {
  const { tmpRoot, configPath } = makeTempProject();
  const initResult = run(['--config', configPath, '--init-baseline']);
  assert.equal(initResult.status, 0, initResult.stderr);

  const newFile = path.join(tmpRoot, 'hygiene-fixtures', 'zzz-new.test.js');
  fs.writeFileSync(
    newFile,
    "'use strict';\nconst { test } = require('node:test');\ntest('x', () => { server.listen(4567); });\n",
  );

  const updateResult = run(['--config', configPath, '--update-baseline']);
  assert.notEqual(updateResult.status, 0);
  assert.match(updateResult.stderr, /would (?:need to add|grow)/);
});


test('H5 recognizes source data flow and ignores unrelated VM or quoted require text', () => {
  const { checkH5 } = require('../tools/test-hygiene-lint');
  assert.equal(checkH5("const src = fs.readFileSync('server.js','utf8'); const body = src.slice(0); const fn = new Function('ctx', body); fn({});").length, 0);
  assert.equal(checkH5("const src = fs.readFileSync('server.js','utf8'); vm.runInNewContext('1'); assert.match(src,/x/);").length, 1);
  assert.equal(checkH5("const src = fs.readFileSync('server.js','utf8'); const fake = \"require('../db')\"; assert.match(src,/x/);").length, 1);
  assert.equal(checkH5("const src = fs.readFileSync('server.js','utf8'); const api = require('../api-prompts'); api.hotkeyEnsureAction({});").length, 0);
  assert.equal(checkH5("const src = fs.readFileSync('server.js','utf8'); require('../tests/helpers/source-slice'); assert.match(src,/x/);").length, 1);
});

// Taint flows through a LOCAL helper's return value, and the
// violation names the readFileSync line without moving the baselined `line`.
test('H5: a local helper that returns source counts as execution evidence; readOnly stays flagged with displayLine', () => {
  const { checkH5 } = require('../tools/test-hygiene-lint');
  const HEADER = "const vm=require('vm');const fs=require('fs');const {extractFunctionSource}=require('./helpers/source-slice');\n";
  const violations = (code) => checkH5(HEADER + code, '.', 'tests/x.test.js');

  // An execution sink fed by a local helper's return value is not a pure
  // source lint, however the helper is declared.
  assert.equal(violations("function fn(){ return extractFunctionSource(fs.readFileSync('public/index.html','utf8'),'x'); }\nvm.runInNewContext(fn(), {});").length, 0, 'function declaration helper');
  assert.equal(violations("const fn = () => extractFunctionSource(fs.readFileSync('public/index.html','utf8'),'x');\nvm.runInNewContext(fn(), {});").length, 0, 'arrow helper');
  assert.equal(violations("const fn = () => { return fs.readFileSync('public/index.html','utf8'); };\nvm.runInNewContext(fn(), {});").length, 0, 'block-body arrow helper');
  assert.equal(violations("const src = extractFunctionSource(fs.readFileSync('public/index.html','utf8'),'x');\nvm.runInNewContext(src, {});").length, 0, 'local variable');
  assert.equal(violations("vm.runInNewContext(extractFunctionSource(fs.readFileSync('public/index.html','utf8'),'x'), {});").length, 0, 'inline call');

  // A test that only asserts on the text is what H-5 forbids...
  const readOnly = violations("const src = extractFunctionSource(fs.readFileSync('public/index.html','utf8'),'x');\nassert.match(src, /foo/);");
  assert.equal(readOnly.length, 1, 'readOnly stays flagged');
  assert.equal(
    readOnly[0].reason,
    'reads production source text but neither imports the code under test nor executes the text it read. fix: require() the module under test, or pass the read text to vm.runIn*Context / new Function — directly, through a local variable, or through a local helper that returns it (e.g. const src = extractFunctionSource(html, "name"); vm.runInNewContext(src, ctx)). A test that only asserts on source text is what H-5 forbids.',
  );

  // ...and a helper that reads source WITHOUT returning it is not evidence.
  assert.equal(violations("function fn(){ fs.readFileSync('public/index.html','utf8'); return '1'; }\nvm.runInNewContext(fn(), {});").length, 1, 'helper that does not return the source');

  // `line` stays 1 (the baseline key hashes line 1's text); displayLine
  // is the line of the readFileSync that made the file a violation.
  const threeLine = violations("const src = extractFunctionSource(\n  fs.readFileSync('public/index.html','utf8'),'x');\nassert.match(src, /foo/);");
  assert.equal(threeLine.length, 1);
  assert.equal(threeLine[0].line, 1);
  assert.equal(threeLine[0].displayLine, 3);
});

// tools/dynamic-require-lint.js fixture coverage. Uses
// --root (fixture-testing only, see the script's header) to point the real
// lint binary at an isolated fs.mkdtempSync() tree instead of REPO_ROOT --
// no git needed (graphLib.listRootFiles is a plain fs walk).
test('dynamic-require-lint: a new undeclared require(variable) fails with file:line; a declared site is exempt; the baseline is shrink-only', () => {
  const DYNAMIC_LINT_BIN = path.join(REPO_ROOT, 'tools', 'dynamic-require-lint.js');
  function runDynamicLint(args) {
    return spawnSync(process.execPath, [DYNAMIC_LINT_BIN, ...args], { encoding: 'utf8' });
  }
  function writeFixtureRoot(sites) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dynamic-require-lint-'));
    scratchDirs.push(tmpRoot);
    fs.mkdirSync(path.join(tmpRoot, SCRIPT_DIR), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'tests'), { recursive: true });
    // L4 is the undeclared dynamic site under test.
    fs.writeFileSync(
      path.join(tmpRoot, SCRIPT_DIR, 'loader.js'),
      "'use strict';\nconst target = process.env.TARGET;\n\nmodule.exports = require(target);\n",
    );
    fs.writeFileSync(path.join(tmpRoot, 'tests', 'test-contracts.json'), JSON.stringify({ version: 1, contracts: [] }));
    fs.writeFileSync(path.join(tmpRoot, 'tests', 'dynamic-requires.json'), JSON.stringify({ version: 1, sites }));
    return tmpRoot;
  }

  // 1) undeclared -- fails, reports <script dir>/loader.js:4.
  const undeclaredRoot = writeFixtureRoot([]);
  const undeclaredResult = runDynamicLint(['--root', undeclaredRoot]);
  assert.notEqual(undeclaredResult.status, 0, undeclaredResult.stdout + undeclaredResult.stderr);
  assert.match(undeclaredResult.stderr, new RegExp(`${SCRIPT_DIR}/loader\\.js:4`));

  // 2) the SAME site declared `argument` -- exempt, lint passes clean.
  const declaredRoot = writeFixtureRoot([{ file: `${SCRIPT_DIR}/loader.js`, line: 0, kind: 'argument' }]);
  const declaredResult = runDynamicLint(['--root', declaredRoot]);
  assert.equal(declaredResult.status, 0, declaredResult.stdout + declaredResult.stderr);
  assert.match(declaredResult.stdout, /OK: 0 pre-existing/);

  // 3) baseline is shrink-only: --update-baseline writes the undeclared count,
  // then removing the site (declaring it) and updating again must SHRINK, and
  // manually re-growing the baseline via --update-baseline without --allow-grow
  // must be refused.
  const initResult = runDynamicLint(['--root', undeclaredRoot, '--update-baseline']);
  assert.equal(initResult.status, 0, initResult.stdout + initResult.stderr);
  const baselinePath = path.join(undeclaredRoot, 'lint', 'dynamic-require-baseline.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.files[`${SCRIPT_DIR}/loader.js`], 1);
  const enforceAfterBaseline = runDynamicLint(['--root', undeclaredRoot]);
  assert.equal(enforceAfterBaseline.status, 0, enforceAfterBaseline.stdout + enforceAfterBaseline.stderr);

  // A second, unrelated NEW undeclared site (not covered by the baselined file)
  // still fails even with a baseline present.
  fs.writeFileSync(
    path.join(undeclaredRoot, SCRIPT_DIR, 'loader2.js'),
    "'use strict';\nmodule.exports = require(process.env.OTHER);\n",
  );
  const newSiteResult = runDynamicLint(['--root', undeclaredRoot]);
  assert.notEqual(newSiteResult.status, 0);
  assert.match(newSiteResult.stderr, new RegExp(`${SCRIPT_DIR}/loader2\\.js:2`));

  // --update-baseline refuses to grow: manually shrink the baseline file below
  // the real count, then updating without --allow-grow must fail.
  fs.rmSync(path.join(undeclaredRoot, SCRIPT_DIR, 'loader2.js'));
  fs.writeFileSync(baselinePath, JSON.stringify({ version: 1, files: {} }));
  const growResult = runDynamicLint(['--root', undeclaredRoot, '--update-baseline']);
  assert.notEqual(growResult.status, 0);
  assert.match(growResult.stderr, /refuses to grow/);
  const allowGrowResult = runDynamicLint(['--root', undeclaredRoot, '--update-baseline', '--allow-grow']);
  assert.equal(allowGrowResult.status, 0, allowGrowResult.stdout + allowGrowResult.stderr);
});


test('transcript ratchet preserves exact site allowances across the CTM directory rename', () => {
  const { violations } = require('../tools/transcript-open-lint');
  const recorded = { file: 'legacy-ctm/lib/sample.js', scope: 'readSample', call: 'readFileSync', arg: 'jsonlPath' };
  const current = { ...recorded, file: 'packages/ctm/lib/sample.js', line: 12 };
  const baseline = { version: 1, sites: [recorded] };
  assert.deepEqual(violations([current], baseline), []);
  assert.equal(violations([current, current], baseline).length, 1, 'rename must not add an allowance');
  assert.equal(violations([{ ...current, scope: 'newReader' }], baseline).length, 1);
  assert.equal(violations([{ ...current, file: 'other/lib/sample.js' }], baseline).length, 1);
});
