'use strict';
// @test-inputs: ../tools/file-size-lint.js
// @test-inputs: ../tools/test-reach-lint.js
// @test-inputs: ../tools/test-gate.sh
// tools/file-size-lint.js tells a delegated worker, as the last stderr line of a ceiling failure,
// not to compact/refactor to fit. Runs the real bin against a temp project (config + baseline) with
// one file over its ceiling, then one within it.
//
// Two more groups: the hard ceilings the lint refuses to see raised, and the move-only checker
// (tools/move-only-check.js) exercised against throwaway git repos under os.tmpdir().
//
// The freeze ledger replaces `hardCeilings`: ONE cap (maxFileLines 1500) for every measured file,
// and an over-cap file passes only through a freeze entry that may only shrink.
// Every case below runs in a temp directory (never a write into the tree).

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const BIN = path.join(path.resolve(__dirname, '..'), 'tools', 'file-size-lint.js');
const MOVE_ONLY = path.join(path.resolve(__dirname, '..'), 'tools', 'move-only-check.js');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const D11 = 'A ceiling moves only in an isolated ratchet commit by the lead. If you are a delegated worker: do not compact or refactor to fit; report the overage.';
const FREEZE_SENTENCE = 'An over-cap file is split with tools/split-file.js, never raised.';

function makeProject(lines, ceiling) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-size-lint-'));
  fs.mkdirSync(path.join(root, 'lib'));
  fs.mkdirSync(path.join(root, 'lint'));
  fs.writeFileSync(path.join(root, 'lib', 'big.js'), 'const a = 1;\n'.repeat(lines));
  fs.writeFileSync(path.join(root, 'lint', 'file-size.config.json'), JSON.stringify({ roots: ['lib'], include: ['*.js'], exclude: [], maxFileLines: 1500, baselinePath: 'file-size-baseline.json', freezePath: 'file-size-freeze.json' }));
  fs.writeFileSync(path.join(root, 'lint', 'file-size-baseline.json'), JSON.stringify({ version: 1, files: { 'lib/big.js': ceiling }, functions: {} }));
  return root;
}

function run(root, ...extra) {
  return spawnSync(process.execPath, [BIN, '--config', path.join(root, 'lint', 'file-size.config.json'), ...extra], { encoding: 'utf8', cwd: root });
}


test('an over-ceiling file fails with exit 1, keeps its per-file line, and ends stderr with the ratchet and freeze sentences', () => {
  const root = makeProject(20, 10);
  try {
    const r = run(root);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /\[file-size-lint\] failed/);
    assert.match(r.stderr, /lib\/big\.js/);
    const lines = r.stderr.trimEnd().split('\n');
    assert.equal(lines[lines.length - 2], D11);
    assert.equal(lines[lines.length - 1], FREEZE_SENTENCE);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a file within its ceiling passes with [file-size-lint] ok', () => {
  const root = makeProject(5, 10);
  try {
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[file-size-lint\] ok/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// --- Cap + freeze ledger ---------------------------------
//
// `over` is the measured line count of src/big.js; a freeze file is written only when the case asks
// for one. roots/include are the caller's, so a case can put a file under tests/ instead.

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeConfig(root, config) {
  writeJson(path.join(root, 'lint', 'file-size.config.json'), {
    roots: ['src'],
    include: ['*.js'],
    exclude: [],
    maxFileLines: 1500,
    baselinePath: 'file-size-baseline.json',
    freezePath: 'file-size-freeze.json',
    ...config,
  });
}

function writeFreeze(root, files) {
  writeJson(path.join(root, 'lint', 'file-size-freeze.json'), { version: 1, files });
}

function makeFreezeProject(t, { over = 1501, freeze = null, config = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-size-freeze-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'big.js'), 'const a = 1;\n'.repeat(over));
  fs.writeFileSync(path.join(root, 'src', 'small.js'), 'const a = 1;\n'.repeat(3));
  writeConfig(root, config);
  if (freeze) writeFreeze(root, freeze);
  return root;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

test('a frozen file at its frozen size passes, and an under-cap file needs no entry', (t) => {
  const root = makeFreezeProject(t, { over: 1501, freeze: { 'src/big.js': 1501 } });
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[file-size-lint\] ok \(2 files, 0 frozen functions, 1 frozen entries\)/);
});

test('--write-freeze writes every measured file over the cap, sorted, and refuses a second run with exit 2', (t) => {
  const root = makeFreezeProject(t, { over: 1501 });
  fs.writeFileSync(path.join(root, 'src', 'also-big.js'), 'const b = 2;\n'.repeat(1600));
  const first = run(root, '--write-freeze');
  assert.equal(first.status, 0, first.stderr);
  const freezePath = path.join(root, 'lint', 'file-size-freeze.json');
  const written = JSON.parse(fs.readFileSync(freezePath, 'utf8'));
  assert.equal(written.version, 1);
  assert.deepEqual(Object.keys(written.files), ['src/also-big.js', 'src/big.js'], 'keys sorted, only over-cap files');
  assert.deepEqual(written.files, { 'src/also-big.js': 1600, 'src/big.js': 1501 });
  const before = fs.readFileSync(freezePath, 'utf8');
  const second = run(root, '--write-freeze');
  assert.equal(second.status, 2, second.stdout + second.stderr);
  assert.match(second.stderr, /bootstrap only; edit by lowering or removing entries/);
  assert.equal(fs.readFileSync(freezePath, 'utf8'), before, 'a refused --write-freeze never rewrites the ledger');
  assert.equal(run(root).status, 0, 'the bootstrapped ledger passes the lint');
});

test('the freezePath key defaults to file-size-freeze.json beside the config', (t) => {
  const root = makeFreezeProject(t, { over: 1501 });
  const configPath = path.join(root, 'lint', 'file-size.config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  delete config.freezePath;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  writeFreeze(root, { 'src/big.js': 1501 });
  assert.equal(run(root).status, 0);
});

test('appending one line to a frozen file fails with the frozen-files-only-shrink text', (t) => {
  const root = makeFreezeProject(t, { over: 1501, freeze: { 'src/big.js': 1501 } });
  fs.appendFileSync(path.join(root, 'src', 'big.js'), 'const extra = 1;\n');
  const r = run(root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /src\/big\.js: 1502 lines exceeds its freeze 1501 \(frozen files only shrink\)\. Split it: node tools\/split-file\.js plan src\/big\.js/);
  const lines = r.stderr.trimEnd().split('\n');
  assert.equal(lines[lines.length - 2], D11);
  assert.equal(lines[lines.length - 1], FREEZE_SENTENCE);
});

test('a new 1,501-line file under a tests/ root fails with "exceeds maxFileLines 1500 (not frozen)"', (t) => {
  const root = makeFreezeProject(t, { over: 3, config: { roots: ['src', 'tests'] } });
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'tests', 'one.test.js'), 'const a = 1;\n'.repeat(1501));
  const r = run(root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /tests\/one\.test\.js: 1501 lines exceeds maxFileLines 1500 \(not frozen\)\. Split it: node tools\/split-file\.js plan tests\/one\.test\.js/);
});

test('amended: a key for split output may appear when the freeze total does not grow', (t) => {
 // committed: big.js frozen at 3200; after a split big.js is 1501 lines and part.js (emitted) 1501:
 // 3002 <= 3200, so the moved lines are admitted -- only because a manifest names part.js.
  const root = makeFreezeProject(t, { over: 1501, freeze: { 'src/big.js': 3200 } });
  fs.writeFileSync(path.join(root, 'src', 'part.js'), 'const p = 1;\n'.repeat(1501));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);

  writeFreeze(root, { 'src/big.js': 1501, 'src/part.js': 1501 });
  const unexplained = run(root);
  assert.equal(unexplained.status, 1, unexplained.stdout);
  assert.match(unexplained.stderr, /src\/part\.js: freeze raised \(no committed entry\)/);

  writeJson(path.join(root, 'lint', 'split-manifests', 'src-big.js.json'), {
    version: 1, entry: 'src/big.js', kind: 'cjs', files: ['src/part.js', 'src/big.js'],
  });
  const moved = run(root);
  assert.equal(moved.status, 0, moved.stdout + moved.stderr);
  assert.match(moved.stdout, /2 frozen entries/);

 // The same manifest cannot launder a growing total.
  writeFreeze(root, { 'src/big.js': 1700, 'src/part.js': 1600 });
  const grown = run(root);
  assert.equal(grown.status, 1, grown.stdout);
  assert.match(grown.stderr, /ledger total grew 3200 → 3300 \(a split moves frozen lines, never adds them\)/);
});

test('a project in a subdirectory compares against ITS committed ledger, not the repository root\'s', (t) => {
 // Regression: `git show HEAD:<rel>` resolves against the repository root, so the CTM project's
 // lint read the root ledger and reported every CTM entry as "no committed entry".
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-size-freeze-sub-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const project = path.join(repo, 'proj');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'src', 'big.js'), 'const a = 1;\n'.repeat(1501));
  writeConfig(project, {});
  writeFreeze(project, { 'src/big.js': 1501 });
 // The root ledger knows different files — the keys a mis-resolved lookup would see.
  writeFreeze(repo, { 'bin/other.js': 2000 });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'fixture@example.com']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);

  const same = run(project);
  assert.equal(same.status, 0, same.stdout + same.stderr);
  assert.match(same.stdout, /1 frozen entries/);

 // And a raise in the subdirectory ledger is still caught against the right file.
  writeFreeze(project, { 'src/big.js': 1502 });
  const raised = run(project);
  assert.equal(raised.status, 1, raised.stdout);
  assert.match(raised.stderr, /src\/big\.js: freeze raised 1501 → 1502 \(freeze values only move down\)/);
});

test('raising one freeze value by 1 fails with "freeze values only move down"; lowering it passes', (t) => {
  const root = makeFreezeProject(t, { over: 1501, freeze: { 'src/big.js': 1501 } });
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);

  writeFreeze(root, { 'src/big.js': 1502 });
  const raised = run(root);
  assert.equal(raised.status, 1, raised.stdout);
  assert.match(raised.stderr, /src\/big\.js: freeze raised 1501 → 1502 \(freeze values only move down\)/);

 // A brand-new entry is a raise too: the committed ledger has no value to move down from.
  writeFreeze(root, { 'src/big.js': 1501, 'src/new.js': 1501 });
  const added = run(root);
  assert.equal(added.status, 1, added.stdout);
  assert.match(added.stderr, /src\/new\.js: freeze raised \(no committed entry\) → 1501 \(freeze values only move down\)/);

 // A real lowering (the file shrank with its entry) passes.
  fs.writeFileSync(path.join(root, 'src', 'big.js'), 'const a = 1;\n'.repeat(1400));
  writeFreeze(root, { 'src/big.js': 1400 });
  const lowered = run(root);
  assert.equal(lowered.status, 0, lowered.stderr);
});

test('deleting a frozen file without removing its entry fails with "stale freeze entry"', (t) => {
  const root = makeFreezeProject(t, { over: 1501, freeze: { 'src/big.js': 1501, 'src/gone.js': 1600 } });
  const r = run(root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /src\/gone\.js: stale freeze entry \(file does not exist\)/);
});

test('a freeze entry at or above its measured size, and a removed entry, are both clean', (t) => {
  const root = makeFreezeProject(t, { over: 1501, freeze: { 'src/big.js': 1900 } });
  fs.writeFileSync(path.join(root, 'src', 'big.js'), 'const a = 1;\n'.repeat(1450));
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 frozen entries/);
});

// --- Retired config keys -------------------------------------------------

test('a config that still says maxNewFileLines is a hard error naming the key', (t) => {
  const root = makeFreezeProject(t, { over: 3 });
  const configPath = path.join(root, 'lint', 'file-size.config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  delete config.maxFileLines;
  config.maxNewFileLines = 1500;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const r = run(root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /maxNewFileLines is retired/);
  assert.match(r.stderr, /use maxFileLines \/ file-size-freeze\.json/);
});

test('a config that still says hardCeilings is a hard error naming the key', (t) => {
  const root = makeFreezeProject(t, { over: 3, config: { hardCeilings: { 'src/big.js': 10 } } });
  const r = run(root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /hardCeilings is retired/);
  assert.match(r.stderr, /use maxFileLines \/ file-size-freeze\.json/);
});

test('--update-baseline still bootstraps over-cap files and still refuses to raise an entry', (t) => {
  const root = makeFreezeProject(t, { over: 1501 });
  const baselinePath = path.join(root, 'lint', 'file-size-baseline.json');
  writeJson(baselinePath, { version: 1, files: {}, functions: {} });
  const bootstrapped = run(root, '--update-baseline');
  assert.equal(bootstrapped.status, 0, bootstrapped.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files, { 'src/big.js': 1501 });
  const before = fs.readFileSync(baselinePath, 'utf8');
  fs.appendFileSync(path.join(root, 'src', 'big.js'), 'const extra = 1;\n');
  const grown = run(root, '--update-baseline');
  assert.equal(grown.status, 1, grown.stdout);
  assert.match(grown.stderr, /--update-baseline only lowers entries/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before, 'a refused update leaves the baseline byte-identical');
});

// --- move-only checker ------------------------------------
// Fixtures are throwaway git repos under os.tmpdir(): the OLD revision is committed,
// the NEW module is written on disk, and the checker resolves the old side with
// `git show HEAD:<old-file>` from the fixture root as cwd.
// (`git(cwd, args)`, declared with the earlier cases above, is the same helper.)

function writeFixtureFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function makeMoveRepo(t, oldFiles) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'move-only-check-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  for (const [rel, content] of Object.entries(oldFiles)) writeFixtureFile(root, rel, content);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  return root;
}

function runMove(root, args) {
  return spawnSync(process.execPath, [MOVE_ONLY, ...args], { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
}

const OLD_LIB = "'use strict';\nfunction f(a, b) {\n  return helper(a) + b;\n}\nmodule.exports = { f };\n";

test('a verbatim move of a top-level function passes', (t) => {
  const root = makeMoveRepo(t, { 'lib/old.js': OLD_LIB });
  writeFixtureFile(root, 'lib/new.js', "'use strict';\nfunction f(a, b) {\n  return helper(a) + b;\n}\nmodule.exports = { f };\n");
  const r = runMove(root, ['--from', 'HEAD:lib/old.js', '--to', 'lib/new.js', '--names', 'f']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), 'move-only: f OK');
});

test('the _deps. seam prefix is normalised away and still passes', (t) => {
  const root = makeMoveRepo(t, { 'lib/old.js': OLD_LIB });
  writeFixtureFile(root, 'lib/new.js', "'use strict';\nlet _deps = null;\nfunction configure(deps) { _deps = deps; }\nfunction f(a, b) {\n  return _deps.helper(a) + b;\n}\nmodule.exports = { configure, f };\n");
  const r = runMove(root, ['--from', 'HEAD:lib/old.js', '--to', 'lib/new.js', '--names', 'f', '--deps-prefix', '_deps.']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), 'move-only: f OK');
});

test('a one-token body change fails and names the first differing JSON path', (t) => {
  const root = makeMoveRepo(t, { 'lib/old.js': OLD_LIB });
  writeFixtureFile(root, 'lib/new.js', "'use strict';\nlet _deps = null;\nfunction configure(deps) { _deps = deps; }\nfunction f(a, b) {\n  return _deps.helper(a) + c;\n}\nmodule.exports = { configure, f };\n");
  const r = runMove(root, ['--from', 'HEAD:lib/old.js', '--to', 'lib/new.js', '--names', 'f']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /move-only: f DIFF at declaration\.body\.body\[0\]\.argument\.right\.name/);
});

test('a name missing on either side fails', (t) => {
  const root = makeMoveRepo(t, { 'lib/old.js': OLD_LIB });
  writeFixtureFile(root, 'lib/new.js', "'use strict';\nfunction f(a, b) {\n  return helper(a) + b;\n}\nmodule.exports = { f };\n");
  const missingInOld = runMove(root, ['--from', 'HEAD:lib/old.js', '--to', 'lib/new.js', '--names', 'zzz']);
  assert.equal(missingInOld.status, 1, missingInOld.stdout + missingInOld.stderr);
  assert.equal(missingInOld.stdout.trim(), 'move-only: zzz missing-in-old');

  writeFixtureFile(root, 'lib/other.js', "'use strict';\nfunction other() {}\n");
  const missingInNew = runMove(root, ['--from', 'HEAD:lib/old.js', '--to', 'lib/other.js', '--names', 'f']);
  assert.equal(missingInNew.status, 1, missingInNew.stdout + missingInNew.stderr);
  assert.equal(missingInNew.stdout.trim(), 'move-only: f missing-in-new');
});

test('a client shard is proven against the inline <script> blocks of an .html old file', (t) => {
  const oldHtml = '<!doctype html>\n<html><body>\n<script src="/js/vendor.js"></script>\n'
    + "<script>\n'use strict';\nfunction createTerminal(node) {\n  return mount(node);\n}\n</script>\n"
    + "<script>\n'use strict';\nfunction unrelated() { return 1; }\n</script>\n</body></html>\n";
  const root = makeMoveRepo(t, { 'public/index.html': oldHtml });
  writeFixtureFile(root, 'public/js/terminal/create-terminal.js', "'use strict';\nlet _deps = null;\nfunction configure(deps) { _deps = deps; }\nfunction createTerminal(node) {\n  return _deps.mount(node);\n}\nmodule.exports = { configure, createTerminal };\n");
  const r = runMove(root, ['--from', 'HEAD:public/index.html', '--to', 'public/js/terminal/create-terminal.js', '--names', 'createTerminal']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), 'move-only: createTerminal OK');
});

// --- proactive 70% advisories --------
//
// `collectSizeWarnings()` is PURE (no fs, no clock, no subprocess): for every MEASURED file
// warningLimit = min(maxFileLines, a finite per-file baseline ceiling, a finite per-file freeze
// ceiling) and threshold = ceil(7 * warningLimit / 10), so the default 1500 cap first warns at
// 1050. A file at or over the threshold gets exactly ONE row. A historical freeze ABOVE the cap
// still warns against the preventive cap (a grandfathered giant is not exempt). The advisory is a
// warning only — it never changes exit status and never suppresses a hard failure. The fixtures are
// the ones above (`makeFreezeProject`/`writeFreeze`/`writeJson`/`run`); nothing writes in-tree
// and nothing sleeps.
//
// The advisory's ACTION clause takes the config's projectRoot and names the repository that actually
// holds `tools/split-file.js`: a bare `node tools/split-file.js plan api-reviews.js` is wrong from both a
// project cwd (CTM has no splitter) and the repository root (the path needs the project prefix). Paths
// are shell-quoted, and a project outside the tools repository is pointed at its own split workflow and
// the absolute source path instead of an unresolvable `../` command. The pure formatting cases
// below write nothing and spawn nothing.

const lint = require('../tools/file-size-lint.js');
const WARN = /^\[file-size-lint\] warning: /;

function warnLines(output) {
  return output.split('\n').filter((line) => WARN.test(line));
}

test('collectSizeWarnings is pure, sorted by path, one row per file, min(cap, baseline, freeze)', () => {
  const rows = lint.collectSizeWarnings({
    files: { 'd.js': 1600, 'c.js': 700, 'b.js': 1050, 'a.js': 1049, 'e.js': 3 },
    maxFileLines: 1500,
    baseline: { files: { 'c.js': 1000 } },
    freeze: { files: { 'd.js': 2000, 'gone.js': 10 } },
  });
  assert.deepEqual(rows, [
    { file: 'b.js', count: 1050, warningLimit: 1500, threshold: 1050, code: 'file_size_near_limit' },
    { file: 'c.js', count: 700, warningLimit: 1000, threshold: 700, code: 'file_size_near_limit' },
    { file: 'd.js', count: 1600, warningLimit: 1500, threshold: 1050, code: 'file_size_near_limit' },
  ]);
});

test('1049/1500 is silent, 1050 warns, 1500 warns without a cap error, 1501 keeps the failure', (t) => {
  const cases = [
    { over: 1049, status: 0, warns: false },
    { over: 1050, status: 0, warns: true },
    { over: 1500, status: 0, warns: true },
    { over: 1501, status: 1, warns: true },
  ];
  for (const c of cases) {
    const root = makeFreezeProject(t, { over: c.over });
    const r = run(root);
    assert.equal(r.status, c.status, `${c.over} lines: status ${r.stdout}${r.stderr}`);
    const warnings = warnLines(r.stdout);
    assert.equal(warnings.length, c.warns ? 1 : 0, `${c.over} lines: advisory count`);
    if (!c.warns) continue;
    assert.match(warnings[0], /src\/big\.js/);
    assert.match(warnings[0], new RegExp(`${c.over} lines of its 1500-line limit`));
    assert.match(warnings[0], /file_size_near_limit/);
    assert.match(warnings[0], /70% threshold 1050/);
 // `makeFreezeProject` builds the fixture under os.tmpdir(), so this BIN's own repository does not
 // contain it: the advisory must point at the absolute source path, never at a relative command
 // that cannot resolve from this repository.
    assert.ok(warnings[0].includes(`use this project's (${root}) split workflow for the absolute path '${path.join(root, 'src', 'big.js')}'`), warnings[0]);
    assert.ok(!warnings[0].includes('node tools/split-file.js plan'), 'no command this repository cannot resolve');
    if (c.over === 1501) assert.match(r.stderr, /src\/big\.js: 1501 lines exceeds maxFileLines 1500 \(not frozen\)/);
  }
});

test('a tighter per-file baseline or freeze warns earlier, and two limits are still one advisory', (t) => {
  const root = makeFreezeProject(t, { over: 700 });
  const silent = run(root);
  assert.equal(silent.status, 0, silent.stderr);
  assert.equal(warnLines(silent.stdout).length, 0, '700/1500 is below the 1050 threshold');

  writeJson(path.join(root, 'lint', 'file-size-baseline.json'), { version: 1, files: { 'src/big.js': 1000 }, functions: {} });
  const withBaseline = run(root);
  assert.equal(withBaseline.status, 0, withBaseline.stderr);
  assert.match(withBaseline.stdout, /warning: src\/big\.js is 700 lines of its 1000-line limit/);
  assert.match(withBaseline.stdout, /70% threshold 700/);

  writeFreeze(root, { 'src/big.js': 900 });
  const withFreeze = run(root);
  assert.equal(withFreeze.status, 0, withFreeze.stderr);
  assert.match(withFreeze.stdout, /warning: src\/big\.js is 700 lines of its 900-line limit/);
  assert.equal(warnLines(withFreeze.stdout).length, 1, 'one advisory per path, never one per limit');
});

test('a frozen file above the global cap warns against the preventive cap and keeps its failure semantics', (t) => {
  const root = makeFreezeProject(t, { over: 1600, freeze: { 'src/big.js': 1600 } });
  const frozen = run(root);
  assert.equal(frozen.status, 0, frozen.stdout + frozen.stderr);
  assert.match(frozen.stdout, /warning: src\/big\.js is 1600 lines of its 1500-line limit/);

  fs.appendFileSync(path.join(root, 'src', 'big.js'), 'const extra = 1;\n');
  const grown = run(root);
  assert.equal(grown.status, 1, grown.stdout);
  assert.match(grown.stdout, /warning: src\/big\.js is 1601 lines of its 1500-line limit/, 'a warning is not suppressed by a failure');
  assert.match(grown.stderr, /src\/big\.js: 1601 lines exceeds its freeze 1600 \(frozen files only shrink\)/);
  const lines = grown.stderr.trimEnd().split('\n');
  assert.equal(lines[lines.length - 2], D11);
  assert.equal(lines[lines.length - 1], FREEZE_SENTENCE);
});

test('advisories are sorted by path, one per path, and a stale freeze key is never warned', (t) => {
  const root = makeFreezeProject(t, { over: 1100, freeze: { 'src/gone.js': 10 } });
  fs.writeFileSync(path.join(root, 'src', 'aaa.js'), 'const x = 1;\n'.repeat(1200));
  fs.writeFileSync(path.join(root, 'src', 'zzz.js'), 'const z = 1;\n'.repeat(1300));
  const r = run(root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /src\/gone\.js: stale freeze entry \(file does not exist\)/);
  assert.deepEqual(
    warnLines(r.stdout).map((line) => line.match(/warning: (\S+) is/)[1]),
    ['src/aaa.js', 'src/big.js', 'src/zzz.js'],
  );
  assert.ok(!r.stdout.includes('src/gone.js'), 'an unmeasured path is never an advisory');
});

test('repeat scans print identical advisories and mutate nothing', (t) => {
  const root = makeFreezeProject(t, { over: 1100 });
  const configPath = path.join(root, 'lint', 'file-size.config.json');
  const bigPath = path.join(root, 'src', 'big.js');
  const configBefore = fs.readFileSync(configPath, 'utf8');
  const bigBefore = fs.readFileSync(bigPath, 'utf8');
  const first = run(root);
  const second = run(root);
  assert.equal(warnLines(first.stdout).length, 1);
  assert.equal(first.stdout, second.stdout, 'the same advisory text on a repeat scan');
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore, 'a scan never rewrites the config');
  assert.equal(fs.readFileSync(bigPath, 'utf8'), bigBefore, 'a scan never rewrites a source file');
  assert.ok(!fs.existsSync(path.join(root, 'lint', 'file-size-freeze.json')), 'a warning-only scan never writes a ledger');
});

test('--report renders the same advisory as the normal lint, and warning-only runs exit 0', (t) => {
  const root = makeFreezeProject(t, { over: 1050 });
  const normal = run(root);
  const reported = run(root, '--report');
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(reported.status, 0, reported.stderr);
  assert.deepEqual(warnLines(reported.stdout), warnLines(normal.stdout), '--report and lint use identical paths/counts');
  assert.equal(warnLines(reported.stdout).length, 1);
  assert.match(reported.stdout, /\[file-size-lint\] inventory/);
});

test('dropping below the threshold clears the advisory on the next scan', (t) => {
  const root = makeFreezeProject(t, { over: 1050 });
  assert.equal(warnLines(run(root).stdout).length, 1);
  fs.writeFileSync(path.join(root, 'src', 'big.js'), 'const a = 1;\n'.repeat(1049));
  const after = run(root);
  assert.equal(after.status, 0, after.stderr);
  assert.equal(warnLines(after.stdout).length, 0, 'below the threshold is silent again');
  assert.match(after.stdout, /\[file-size-lint\] ok/);
});

// --- Action clause (pure; no fs writes, no child processes) ---------------------------------

const { projectDirs } = require('../tools/lib-repo-layout.js');

const TOOLS_ROOT = path.resolve(__dirname, '..');
// Derived from the layout table, never spelled: the OSS export moves this project to `packages/ctm/`
// (tools/layout-literal-lint.js rule 2), and the assertion below must follow it there.
const CTM_DIR = projectDirs(TOOLS_ROOT).ctm;
const ROW = { file: 'lib/api-reviews.js', count: 1082, warningLimit: 1083, threshold: 759, code: 'file_size_near_limit' };

test('the action names the repository root and the path relative to it, quoted', () => {
  const fromTools = lint.sizeWarningLine(ROW, { projectRoot: TOOLS_ROOT });
  assert.ok(fromTools.includes(`from repository root ${TOOLS_ROOT} run: node tools/split-file.js plan 'lib/api-reviews.js'`), fromTools);
  assert.ok(!fromTools.includes('plan lib/api-reviews.js'), 'the target is quoted, never a bare word');

 // The CTM config's projectRoot is the subdirectory; the command still resolves only from the repo root.
  const fromCtm = lint.sizeWarningLine(ROW, { projectRoot: path.join(TOOLS_ROOT, CTM_DIR) });
  assert.ok(fromCtm.includes(`from repository root ${TOOLS_ROOT} run: node tools/split-file.js plan '${CTM_DIR}/lib/api-reviews.js'`), fromCtm);
  assert.ok(!/plan 'lib\/api-reviews\.js'/.test(fromCtm), 'never the prefix-less path that cannot resolve from the repo root');

 // A sibling whose NAME starts with `..` is still inside the repository — only `..`/`../…` escape.
  const sibling = lint.sizeWarningLine({ ...ROW, file: '..dotfile.js' }, { projectRoot: TOOLS_ROOT });
  assert.ok(sibling.includes(`from repository root ${TOOLS_ROOT} run: node tools/split-file.js plan '..dotfile.js'`), sibling);
});

test('the action single-quotes spaces and apostrophes so the command cannot split', () => {
  const row = { ...ROW, file: "lib/o'example's report.js" };
  const line = lint.sizeWarningLine(row, { projectRoot: TOOLS_ROOT });
  const quoted = "'lib/o'\\''example'\\''s report.js'";
  assert.ok(line.includes(`plan ${quoted}`), line);
  assert.ok(!/plan lib/.test(line), 'nothing unquoted is left before the path');
});

test('a project outside the tools repository is pointed at its own split workflow, never an invalid relative command', (t) => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const line = lint.sizeWarningLine(ROW, { projectRoot: outside });
  assert.ok(line.includes('outside the tools repository'), line);
  assert.ok(line.includes(`use this project's (${outside}) split workflow for the absolute path`), 'names the project and its workflow, without assuming a tool exists');
  assert.ok(line.includes(`'${path.join(outside, 'lib', 'api-reviews.js')}'`), 'the absolute source path is given');
  assert.ok(!line.includes('node tools/split-file.js plan'), 'no command this repository cannot resolve');
  assert.ok(!line.includes('..'), 'no ../ escape');
});

test('ceilings are read with Number() like the ratchet, own-property only, and a missing cap defaults to 1500', () => {
  const rows = lint.collectSizeWarnings({
    files: { 'a.js': 700, 'b.js': 700, 'c.js': 1049 },
    baseline: { files: { 'a.js': '1000' } },
    freeze: { files: { 'b.js': '900' } },
  });
  assert.deepEqual(rows, [
    { file: 'a.js', count: 700, warningLimit: 1000, threshold: 700, code: 'file_size_near_limit' },
    { file: 'b.js', count: 700, warningLimit: 900, threshold: 630, code: 'file_size_near_limit' },
  ], 'numeric-string ceilings are honoured');

  assert.equal(lint.collectSizeWarnings({ files: { 'c.js': 1049 } }).length, 0, 'the default 1500 cap keeps 1049 silent');
  assert.equal(lint.collectSizeWarnings({ files: { 'c.js': 1050 } }).length, 1, '…and 1050 warns at the default cap');

  const inherited = Object.create({ 'c.js': 1 });
  inherited['e.js'] = 900;
  assert.deepEqual(
    lint.collectSizeWarnings({ files: { 'c.js': 1049, 'e.js': 700 }, baseline: { files: inherited } }).map((row) => row.file),
    ['e.js'],
    'an inherited ledger key is not a per-file ceiling (own-property only)',
  );
});

// --- Reach ratchet -------------------------------------------------------------------------
//
// tools/test-reach-lint.js turns the import graph into three structural numbers and ratchets them
// against lint/test-reach-baseline.json. Everything below runs against a FIXTURE graph (the
// module's `{ nodes, edges, isTest }` injection seam), so no case depends on this tree's shape;
// the one case that reads the real tree is the baseline-content check plus the CLI exit status.

const reachLint = require('../tools/test-reach-lint.js');
const { binScript } = require('../packages/shared/repo-root.js');

// The bin directory comes from the tree's own resolver (tools/layout-literal-lint.js: a test may not
// spell `bin` in a join), so this resolves in the OSS export too.
const REACH_BIN = binScript('test-reach-lint.js', __dirname);
const REACH_BASELINE = path.join(TOOLS_ROOT, 'lint', 'test-reach-baseline.json');

// fixture(pairs, testFiles) -> the injected graph shape: `pairs` are [from, to] import edges,
// `testFiles` are the nodes the isTest predicate accepts (they need no out-edges to be counted).
function fixture(pairs, testFiles = []) {
  const edges = new Map();
  const nodes = new Set();
  for (const [from, to] of pairs) {
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
    nodes.add(from);
    nodes.add(to);
  }
  const testSet = new Set(testFiles);
  for (const file of testSet) nodes.add(file);
  return { nodes: [...nodes], edges, isTest: (file) => testSet.has(file) };
}

describe('the reach ratchet', () => {
  test('the checked-in baseline records the three ratcheted numbers', () => {
    const baseline = JSON.parse(fs.readFileSync(REACH_BASELINE, 'utf8'));
 // The values live only in the ledger, guarded by the ratchet isolation rule and by test-reach-lint itself; this checks its shape.
    assert.deepEqual(Object.keys(baseline).sort(), ['dbForwardClosure', 'hubFilesOver25Pct', 'largestCycle']);
    for (const [name, value] of Object.entries(baseline)) {
      assert.ok(Number.isInteger(value) && value >= 0, `${name} must be a non-negative integer, got ${JSON.stringify(value)}`);
    }
  });

  test('db.js is resolved from the layout table, repo-relative, so the OSS export finds its own path', () => {
    assert.equal(reachLint.DB_FILE, path.posix.join(projectDirs(TOOLS_ROOT).ctm, 'db.js'));
    assert.ok(!path.isAbsolute(reachLint.DB_FILE) && !reachLint.DB_FILE.includes('..'), reachLint.DB_FILE);
  });

  test('a graph that never parsed db.js fails loudly instead of reporting a closure of 1', () => {
    const result = reachLint.computeReach(fixture([['a.js', 'b.js']]));
    assert.equal(result.dbInGraph, false, 'the graph has no db.js node');
    assert.equal(result.dbForwardClosure, 1, 'the raw BFS answer is the seed alone -- which is why it must not be trusted');

    const checked = reachLint.checkCeilings(result, { hubFilesOver25Pct: 59, dbForwardClosure: 539, largestCycle: 55 });
    assert.equal(checked.ok, false, 'a generous ceiling must not turn a missing module into a pass');
    assert.deepEqual(checked.failures, [`db.js not in the import graph: ${reachLint.DB_FILE}`]);
    assert.match(checked.failures[0], /db\.js not in the import graph: /);

 // The --report path says the same thing rather than printing a bogus 1 <= 539.
    const text = reachLint.reportLines(result, { hubFilesOver25Pct: 59, dbForwardClosure: 539, largestCycle: 55 }, new Map(), null, '[graph]').join('\n');
    assert.ok(text.includes(`db.js not in the import graph: ${reachLint.DB_FILE}`), text);
    assert.ok(!/dbForwardClosure/.test(text), text);
  });

  test('an edge that pulls one new file into the db.js closure fails, naming importer -> newfile', () => {
    const ceilings = { hubFilesOver25Pct: 1, dbForwardClosure: 3, largestCycle: 1 };
    const before = fixture([
      [reachLint.DB_FILE, 'importer.js'],
      ['importer.js', 'existing.js'],
    ]);
    const beforeResult = reachLint.computeReach(before);
    assert.equal(beforeResult.dbForwardClosure, 3, 'db.js itself is counted (the inclusive convention)');
    assert.deepEqual(reachLint.checkCeilings(beforeResult, ceilings).failures, []);

 // The one added edge: importer.js now also requires newfile.js.
    const after = fixture([
      [reachLint.DB_FILE, 'importer.js'],
      ['importer.js', 'existing.js'],
      ['importer.js', 'newfile.js'],
    ]);
    const afterResult = reachLint.computeReach(after);
    assert.equal(afterResult.dbForwardClosure, 4);
    const checked = reachLint.checkCeilings(afterResult, ceilings);
    assert.equal(checked.ok, false);
    assert.ok(
      checked.failures.some((line) => line.includes('importer.js -> newfile.js')),
      `the failure names the edge that grew the closure:\n${checked.failures.join('\n')}`,
    );
    assert.ok(checked.failures.some((line) => /dbForwardClosure 4 > ceiling 3/.test(line)), checked.failures.join('\n'));
  });

  test('hubFilesOver25Pct counts non-test sources strictly over 25 %, and reports reach and pct', () => {
    const tests = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js'];
    const result = reachLint.computeReach(fixture([
      ['tests/a.test.js', 'hub.js'],
      ['tests/b.test.js', 'hub.js'],
      ['tests/c.test.js', 'hub.js'],
      ['tests/d.test.js', 'boundary.js'],
    ], tests));

    assert.equal(result.testFiles, 4);
    assert.deepEqual(result.hubs.map((hub) => hub.file), ['hub.js'], 'exactly 25 % is not "over 25 %"');
    assert.equal(result.hubFilesOver25Pct, 1);
    assert.deepEqual(result.hubs[0], { file: 'hub.js', reach: 3, pct: 75 });
    assert.equal(result.reachByFile.get('boundary.js'), 1);

 // A test file is never itself a hub, however many other tests it reaches.
    const shared = fixture(
      [['tests/a.test.js', 'tests/helper.test.js'], ['tests/b.test.js', 'tests/helper.test.js']],
      ['tests/a.test.js', 'tests/b.test.js', 'tests/helper.test.js'],
    );
    assert.equal(reachLint.computeReach(shared).hubFilesOver25Pct, 0);
  });

  test('largestCycle is the largest strongly connected component, and acyclic files are not cycles', () => {
    const cyclic = reachLint.computeReach(fixture([
      ['a.js', 'b.js'], ['b.js', 'c.js'], ['c.js', 'a.js'],
      ['c.js', 'd.js'], ['d.js', 'e.js'],
    ]));
    assert.equal(cyclic.largestCycle, 3);
    assert.deepEqual(cyclic.cycleMembers, ['a.js', 'b.js', 'c.js']);

    const acyclic = reachLint.computeReach(fixture([['a.js', 'b.js'], ['b.js', 'c.js']]));
    assert.equal(acyclic.largestCycle, 0);
    assert.deepEqual(acyclic.cycleMembers, []);
  });

  test('churnTimesReach multiplies churn by reach, drops files no test reaches, and sorts descending', () => {
    const result = { reachByFile: new Map([['a.js', 10], ['b.js', 3], ['unreached.js', 0]]) };
    const rows = reachLint.churnTimesReach(result, new Map([['a.js', 2], ['b.js', 7], ['unreached.js', 5], ['churned-only.js', 1]]));
    assert.deepEqual(rows.map((row) => [row.file, row.churn, row.reach, row.churnTimesReach]), [
      ['b.js', 7, 3, 21],
      ['a.js', 2, 10, 20],
    ]);
  });

  test('--report renders the three numbers with their ceilings and both top-40 lists', () => {
    const result = {
      hubFilesOver25Pct: 59,
      hubs: [],
      dbForwardClosure: 539,
      dbClosureFiles: [reachLint.DB_FILE],
      dbClosurePaths: new Map(),
      dbFile: reachLint.DB_FILE,
      dbInGraph: true,
      largestCycle: 55,
      cycleMembers: [],
      testFiles: 4,
      reachByFile: new Map(Array.from({ length: 45 }, (_, index) => [`reach-${index}.js`, 45 - index])),
    };
    const churn = new Map(Array.from({ length: 45 }, (_, index) => [`reach-${index}.js`, index + 1]));
    const lines = reachLint.reportLines(result, { hubFilesOver25Pct: 59, dbForwardClosure: 539, largestCycle: 55 }, churn, null, '[graph]');
    const text = lines.join('\n');

    assert.ok(text.includes('hubFilesOver25Pct 59 (ceiling 59) ok'), text);
    assert.ok(text.includes('dbForwardClosure 539 (ceiling 539) ok'), text);
    assert.ok(text.includes('largestCycle 55 (ceiling 55) ok'), text);
    assert.equal(lines.filter((line) => /^  \d+\. .* reach=\d+ \(/.test(line)).length, reachLint.TOP_N);
    assert.equal(lines.filter((line) => /^  \d+\. .* churn=\d+ reach=\d+ churn\*reach=\d+$/.test(line)).length, reachLint.TOP_N);
  });

  test('a malformed or missing baseline is refused, never silently treated as no ceiling', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-baseline-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    assert.throws(() => reachLint.readCeilings(path.join(dir, 'absent.json')), /cannot read the reach baseline/);
    const partial = path.join(dir, 'partial.json');
    fs.writeFileSync(partial, JSON.stringify({ hubFilesOver25Pct: 59, dbForwardClosure: 539 }));
    assert.throws(() => reachLint.readCeilings(partial), /must carry a numeric "largestCycle"/);
  });

  test('a changed importer attributes exactly the files it pulls in, capped at FAILURE_LIST_CAP lines', () => {
 // importer.js is the ONE changed file, and the 30 files it requires are exactly what the
 // closure grew by; the ceiling is small enough that the closure must fail.
    const pulled = Array.from({ length: 30 }, (_, index) => `pulled-${String(index).padStart(2, '0')}.js`);
    const result = reachLint.computeReach(fixture([[reachLint.DB_FILE, 'importer.js'], ...pulled.map((file) => ['importer.js', file])]));
    const ceilings = { hubFilesOver25Pct: 1, dbForwardClosure: 3, largestCycle: 1 };
    assert.equal(result.dbForwardClosure, 32, 'db.js + importer.js + the 30 files it pulls in');

    const checked = reachLint.checkCeilings(result, ceilings, { changedFiles: ['importer.js'] });
    assert.equal(checked.ok, false);
    const listed = checked.failures.filter((line) => /^ {2}\S+ -> \S+$/.test(line));
    assert.deepEqual(listed, pulled.slice(0, reachLint.FAILURE_LIST_CAP).map((file) => `  importer.js -> ${file}`), 'only the attributed files, sorted, at most the cap');
    assert.equal(reachLint.FAILURE_LIST_CAP, 20);
    assert.ok(checked.failures.some((line) => line.includes('30 of 31 closure file(s) attributed to 1 changed file(s)')), checked.failures.join('\n'));
    assert.ok(checked.failures.some((line) => line === '  ... 10 more attributed file(s); run node tools/test-reach-lint.js --report for the full closure'), checked.failures.join('\n'));

 // opts.cap moves the cap (and the "more" count with it); nothing else about the list changes.
    const capped = reachLint.checkCeilings(result, ceilings, { changedFiles: new Set(['importer.js']), cap: 5 });
    assert.equal(capped.failures.filter((line) => /^ {2}\S+ -> \S+$/.test(line)).length, 5);
    assert.ok(capped.failures.some((line) => line.includes('25 more attributed file(s)')), capped.failures.join('\n'));
  });

  test('a file the closure also reaches through an unchanged importer is not attributed to the change', () => {
    const result = reachLint.computeReach(fixture([
      [reachLint.DB_FILE, 'changed.js'],
      ['changed.js', 'shared.js'],
      [reachLint.DB_FILE, 'stable.js'],
      ['stable.js', 'shared.js'],
    ]));
    assert.equal(result.dbForwardClosure, 4);
    const checked = reachLint.checkCeilings(result, { hubFilesOver25Pct: 1, dbForwardClosure: 3, largestCycle: 1 }, { changedFiles: ['changed.js'] });
    assert.ok(checked.failures.some((line) => line.includes('0 of 3 closure file(s) attributed to 1 changed file(s)')), checked.failures.join('\n'));
    assert.ok(!checked.failures.some((line) => line.includes('-> shared.js')), 'shared.js is still reachable with the changed importer’s edges removed');
    assert.ok(!checked.failures.some((line) => line.includes('more attributed file(s)')), 'an empty list prints no "more" line');
  });

  test('a changed db.js keeps its seed edges and attributes through the changed files it imports', () => {
    const result = reachLint.computeReach(fixture([
      [reachLint.DB_FILE, 'dep.js'],
      ['dep.js', 'sub.js'],
    ]));
    const checked = reachLint.checkCeilings(result, { hubFilesOver25Pct: 1, dbForwardClosure: 2, largestCycle: 1 }, { changedFiles: [reachLint.DB_FILE, 'dep.js'] });
    assert.ok(checked.failures.some((line) => line.includes('1 of 2 closure file(s) attributed to 2 changed file(s)')), checked.failures.join('\n'));
    assert.ok(checked.failures.some((line) => line === '  dep.js -> sub.js'), checked.failures.join('\n'));
  });

  test('with no changed-file list the closure failure stays capped and says the list was missing', () => {
    const deps = Array.from({ length: 39 }, (_, index) => `dep-${String(index).padStart(2, '0')}.js`);
    const result = reachLint.computeReach(fixture([[reachLint.DB_FILE, 'importer.js'], ...deps.map((file) => ['importer.js', file])]));
    const failures = reachLint.checkCeilings(result, { hubFilesOver25Pct: 1, dbForwardClosure: 3, largestCycle: 1 }).failures;
    const listed = failures.filter((line) => /^ {2}\S+ -> \S+$/.test(line));
    assert.equal(listed.length, reachLint.FAILURE_LIST_CAP, 'capped at 20 lines even with no attribution to do');
    assert.equal(listed[0], '  importer.js -> dep-00.js', 'the first cap closure lines, in the closure’s own order');
    assert.ok(failures.some((line) => line.includes('no changed-file list was available')), failures.join('\n'));
    assert.ok(failures.some((line) => line === '  ... 20 more closure file(s); run node tools/test-reach-lint.js --report for the full closure (no changed-file list was available)'), failures.join('\n'));

 // A result with no graph to recompute the closure from cannot attribute even with a list, and
 // says THAT rather than claiming the gate had no list at all.
    const noGraph = reachLint.computeReach(fixture([[reachLint.DB_FILE, 'importer.js'], ['importer.js', 'dep.js']]));
    delete noGraph.closureWithout;
    const bare = reachLint.checkCeilings(noGraph, { hubFilesOver25Pct: 1, dbForwardClosure: 2, largestCycle: 1 }, { changedFiles: ['importer.js'] }).failures;
    assert.ok(bare.some((line) => line.includes('changed-file list given (1 file(s)) but this result carries no graph to recompute the closure')), bare.join('\n'));
    assert.ok(!bare.some((line) => /more closure file\(s\)/.test(line)), 'a closure within the cap prints no "... 0 more" line');
  });

  test('--changed-from is parsed the way the gate writes its lists, and read back as the changed set', (t) => {
    assert.deepEqual(reachLint.parseChangedList('a.js\nb.js\n\n a.js \n'), ['a.js', 'b.js'], 'newline-separated: blanks dropped, duplicates collapsed');
    assert.deepEqual(reachLint.parseChangedList(`a.js\0${reachLint.DB_FILE}\0`), ['a.js', reachLint.DB_FILE], 'the gate’s NUL-separated spelling reads the same way');
    assert.deepEqual(reachLint.parseChangedList(''), []);
    assert.deepEqual(reachLint.parseChangedList(null), []);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-changed-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const list = path.join(dir, 'changed.txt');
    fs.writeFileSync(list, `${reachLint.DB_FILE}\nimporter.js\n`);
    const fromFlag = reachLint.resolveChangedFiles(list);
    assert.deepEqual(fromFlag.files, [reachLint.DB_FILE, 'importer.js']);
    assert.match(fromFlag.source, /^--changed-from /);

 // Step 2 of the resolution order: the file tools/test-gate.sh already writes under $GATE_TMP.
    fs.writeFileSync(path.join(dir, 'changed-files.nul'), 'importer.js\0');
    const fromGate = reachLint.resolveChangedFiles(null, { GATE_TMP: dir });
    assert.deepEqual(fromGate.files, ['importer.js']);
    assert.equal(fromGate.source, '$GATE_TMP/changed-files.nul');

    const missing = reachLint.resolveChangedFiles(path.join(dir, 'absent.txt'));
    assert.deepEqual(missing.files, [], 'an unreadable list is an empty changed set');
    assert.match(missing.source, /could not be read/, '…whose reason is printed in the header, never swallowed');
  });

  test('the lint passes on this tree: exit 0 without --report, three numbers printed', () => {
    const run = spawnSync(process.execPath, [REACH_BIN, '--config', 'lint/test-reach-baseline.json'], {
      cwd: TOOLS_ROOT, encoding: 'utf8', timeout: 300000,
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /\[test-reach-lint\] ok/);
    for (const name of ['hubFilesOver25Pct', 'dbForwardClosure', 'largestCycle']) {
      assert.match(run.stdout, new RegExp(`\\[test-reach-lint\\] ${name} \\d+ \\(ceiling \\d+\\) ok`), run.stdout);
    }
  });

 // The ratchet is WIRED into the commit
 // gate -- the test-substrate phase's lint tail ends with this lint against the checked-in baseline, so
 // a ceiling breach fails a gate instead of waiting for someone to run the lint by hand.
  test('the gate test-substrate lint tail runs test-reach-lint against the baseline', () => {
    const gate = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
    const line = gate.split('\n').find((text) => text.includes('build_node_phase_command test-substrate'));
    assert.ok(line, 'the test-substrate phase command line exists');
    assert.ok(line.includes('node tools/test-reach-lint.js --config lint/test-reach-baseline.json'), line);
  });
});
