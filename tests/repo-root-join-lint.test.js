'use strict';
// @test-inputs: ../tools/repo-root-join-lint.js ../packages/ctm/server.js ../packages/ctm/server/
// tools/repo-root-join-lint.js: a literal join segment naming this repository's bin directory or its
// agent project on a REPO-ROOT base fails; the same segment on a temp/config dir passes, and so does
// the bin-directory resolver (packages/shared/repo-root.js binScript/resolveBinDir). The OSS export renames
// tools/ -> tools/ and packages/agent/ -> packages/agent/, so a literal on a repo root is a path the exported
// tree does not have. The fixtures below model the repository, so their directory names, their `..`
// walks to the repo root and the segments the lint reports all come from the layout table.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { binDirName, binScript, resolveRepoRoot, SCRIPTS_DIR_NAME } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { browserSplitFixture } = require('./helpers/browser-split-fixture');

const LINT = binScript('repo-root-join-lint.js', __dirname);
const ROOT = resolveRepoRoot(__dirname);
// 'bin' here, 'tools' in the export -- the directory the lint calls the bin directory.
const BIN_NAME = binDirName(__dirname);
// Both projects' directory names come from the layout table, never a literal. The fixtures below
// lay their directories out with these names.
const CTM_DIR = projectDirs(ROOT).ctm;
const AGENT_DIR = projectDirs(ROOT)['memda'];
// The literal argument list a fixture spells for a directory: one arg per path component.
const argsFor = (dir) => dir.split('/').map((component) => `'${component}'`).join(', ');
// A fixture file at `<dir>/<leaf>/<name>.js` walks `dir`'s components plus its own directory back up
// to the fixture repo root -- the depth the lint must see as the root for a REPO_ROOT join to fail.
const walkFrom = (dir) => [...Array(dir.split('/').length + 1)].map(() => "'..'").join(', ');
const CTM_WALK = walkFrom(CTM_DIR);

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

// A fake repository: `files` maps a repo-relative path to its source text.
function writeFiles(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-root-join-lint-'));
  tmpRoots.push(root);
  writeFiles(root, files);
  return root;
}

test('browser v2 members retain one original logical join scope in both entry roles', () => {
  const { logicalInputs, scanFile } = require('../tools/repo-root-join-lint');
  for (const dual of [false, true]) {
    const root = makeRepo({});
    const entry = 'public/js/owner.js';
    const source = "(function () { const path = require('node:path'); function join() { return path.join(__dirname, '..', '..', "
      + JSON.stringify(BIN_NAME) + ", 'run.js'); } window.Owner = { join };"
      + (dual ? ' if (typeof module !== "undefined") module.exports = window.Owner;' : '') + ' })();\n';
    const owner = browserSplitFixture(root, { entry, source });
    const inputs = logicalInputs(root, owner.manifest.files);
    assert.equal(inputs.size, 1);
    const expected = scanFile(entry, source, root);
    assert.ok(expected.length > 0);
    assert.deepEqual(scanFile(entry, inputs.get(entry), root), expected);
  }
});

test('browser v2 root joins refuse missing ownership, stale provenance and extra member claims', () => {
  const { logicalInputs } = require('../tools/repo-root-join-lint');
  for (const mutation of ['manifest', 'record', 'plan', 'extra', 'mixed-version']) {
    const root = makeRepo({});
    const owner = browserSplitFixture(root, { entry: 'public/js/owner.js', source: '(function () { window.Owner = {}; })();\n' });
    const manifestPath = path.join(root, owner.manifestPath);
    if (mutation === 'manifest') fs.unlinkSync(manifestPath);
    if (mutation === 'record') fs.unlinkSync(path.join(root, owner.manifest.logical.recordPath));
    if (mutation === 'plan') owner.manifest.planSha256 = '0'.repeat(64);
    if (mutation === 'extra') owner.manifest.files.push('public/js/unclaimed.js');
    if (mutation === 'mixed-version') owner.manifest.version = 1;
    if (['plan', 'extra', 'mixed-version'].includes(mutation)) fs.writeFileSync(manifestPath, JSON.stringify(owner.manifest));
    assert.throws(() => logicalInputs(root, owner.manifest.files), undefined, mutation);
  }
});

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

// A real (index-backed) fixture repo, committed: the lint's OWN `git ls-files` listing is under test
// when it is run without explicit files, so the fixture has to be a work tree.
function makeGitRepo(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-root-join-git-')));
  tmpRoots.push(root);
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'fixture']);
  return root;
}

function runLint(root, extra = []) {
  const files = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (/\.[cm]?js$/.test(ent.name)) files.push(path.relative(root, abs));
    }
  }(root));
  const res = spawnSync(process.execPath, [LINT, '--root', root, ...extra, '--', ...files], { encoding: 'utf8' });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

// The same run with NO file arguments: the lint lists the tree itself.
function runLintListed(root, extra = []) {
  const res = spawnSync(process.execPath, [LINT, '--root', root, ...extra], { encoding: 'utf8' });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

// A repo-root literal join, at line 3 of the file it is written into.
const VIOLATION = [
  "const path = require('path');",
  "const REPO_ROOT = path.resolve(__dirname, '..');",
  `const x = path.join(REPO_ROOT, '${BIN_NAME}', 'test-gate.sh');`,
  '',
].join('\n');

test(`a REPO_ROOT join with a literal ${BIN_NAME} segment exits 1 and names file:line`, () => {
  const root = makeRepo({
    [`${BIN_NAME}/a.js`]: [
      "const path = require('path');",
      "const REPO_ROOT = path.resolve(__dirname, '..');",
      `const x = path.join(REPO_ROOT, '${BIN_NAME}', 'test-gate.sh');`,
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`${BIN_NAME}/a\\.js:3\\b`));
  assert.match(r.out, new RegExp(`'${BIN_NAME}'`));
});

test(`a '${AGENT_DIR}' segment, a trainDir parameter, a member REPO_ROOT and an inline __dirname walk all fail`, () => {
  const root = makeRepo({
    [`${CTM_DIR}/lib/b.js`]: [
      "const path = require('path');",
      `function plan(trainDir) { return path.join(trainDir, '${BIN_NAME}', 'test-plan.js'); }`,
      `const brain = path.join(path.resolve(__dirname, ${CTM_WALK}), ${argsFor(AGENT_DIR)}, 'brain.js');`,
      `const lint = path.join(routingLint.REPO_ROOT, '${BIN_NAME}/routing-authority-lint.js');`,
      `const doctor = path.join(__dirname, ${CTM_WALK}, '${BIN_NAME}', 'deps-doctor.js');`,
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 1, r.out);
  for (const line of [2, 3, 4, 5]) assert.match(r.out, new RegExp(`${CTM_DIR}/lib/b\\.js:${line}\\b`));
});

test('a mkdtemp dir, a package-root ROOT and a nested package bin dir pass', () => {
  const root = makeRepo({
    [`${CTM_DIR}/bin/c.js`]: [
      "const fs = require('fs'); const os = require('os'); const path = require('path');",
      "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));",
      "const pathBin = path.join(dir, 'bin');",
      "const ROOT = path.resolve(__dirname, '..');",
      `const ctmBin = path.join(ROOT, 'bin', 'main-thread-lint.js');`,
      `const REPO_ROOT = path.resolve(__dirname, ${CTM_WALK});`,
      `const pkgBin = path.join(REPO_ROOT, ${argsFor(CTM_DIR)}, 'bin');`,
      `const text = "path.join(REPO_ROOT, ${argsFor(CTM_DIR)}, 'bin', 'x.js')"; // path.join(REPO_ROOT, 'bin')`,
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out.trim().split('\n').length, 1, `one line when clean:\n${r.out}`);
});

test('resolver use passes', () => {
  const root = makeRepo({
    [`${BIN_NAME}/d.js`]: [
      "const path = require('path');",
      "const { binScript, resolveBinDir } = require('../packages/shared/repo-root');",
      "const REPO_ROOT = path.resolve(__dirname, '..');",
      "const gate = binScript('test-gate.sh', __dirname, { root: REPO_ROOT });",
      "const bin = resolveBinDir(__dirname, { root: REPO_ROOT });",
      "const progress = path.join(bin, 'test-gate-progress.js');",
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 0, r.out);
});

test('scriptFile()/resolveScriptsDir() use passes (the db-schema-source-files.js guard-file shape)', () => {
  const root = makeRepo({
    [`${BIN_NAME}/d2.js`]: [
      "const path = require('path');",
      "const { scriptFile, resolveScriptsDir } = require('../packages/shared/repo-root');",
      "const REPO_ROOT = path.resolve(__dirname, '..');",
      "const guard = scriptFile('conversation-storage-v2-migration.js', __dirname, { root: REPO_ROOT });",
      "const dir = resolveScriptsDir(__dirname, { root: REPO_ROOT });",
      "const other = path.join(dir, 'conversation-storage-v2-placement.js');",
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 0, r.out);
});

test(`a REPO_ROOT join with a literal '${SCRIPTS_DIR_NAME}' segment exits 1 and names file:line`, () => {
  const root = makeRepo({
    [`${BIN_NAME}/scripts-join.js`]: [
      "const path = require('path');",
      "const REPO_ROOT = path.resolve(__dirname, '..');",
      `const x = path.join(REPO_ROOT, '${SCRIPTS_DIR_NAME}', 'conversation-storage-v2-migration.js');`,
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`${BIN_NAME}/scripts-join\\.js:3\\b`));
  assert.match(r.out, new RegExp(`'${SCRIPTS_DIR_NAME}'`));
});

// `tools/blog-demo/**` routes to a different export destination than the rest of `tools/`
// (the export routing registry's `site` rule), never the merged `tools/` directory the bare
// `scripts` rule above is about -- a literal naming that subtree stays exempt.
test(`a '${SCRIPTS_DIR_NAME}/blog-demo' literal on a repo-root base passes`, () => {
  const root = makeRepo({
    [`${BIN_NAME}/blog-demo-join.js`]: [
      "const path = require('path');",
      "const REPO_ROOT = path.resolve(__dirname, '..');",
      `const x = path.join(REPO_ROOT, '${SCRIPTS_DIR_NAME}', 'blog-demo', 'seed-manifest.json');`,
      `const y = path.join(REPO_ROOT, '${SCRIPTS_DIR_NAME}/blog-demo', 'seed-manifest.json');`,
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 0, r.out);
});

test('a baseline grandfathers a recorded site and still fails a new one', () => {
  const root = makeRepo({
    [`${BIN_NAME}/e.js`]: [
      "const path = require('path');",
      "const REPO_ROOT = path.resolve(__dirname, '..');",
      `const cfg = path.join(REPO_ROOT, ${argsFor(AGENT_DIR)}, 'lint', 'x.json');`,
      '',
    ].join('\n'),
  });
  const baseline = path.join(root, 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify({ version: 1, sites: [
    { file: `${BIN_NAME}/e.js`, base: 'REPO_ROOT', segment: AGENT_DIR, count: 1, keep: 'no package resolver yet' },
  ] }));
  assert.equal(runLint(root, ['--baseline', baseline]).status, 0);
  fs.appendFileSync(path.join(root, `${BIN_NAME}/e.js`), `const more = path.join(REPO_ROOT, ${argsFor(AGENT_DIR)}, 'brain.js');\n`);
  const r = runLint(root, ['--baseline', baseline]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`${BIN_NAME}/e\\.js:4\\b`));
});

// The three cases below run the lint with NO file arguments, so its own `git ls-files` listing is
// what decides: a new file that was never `git add`ed must still be scanned (the pre-commit hook
// scans it through the index, so a pre-add run that says "ok" is a false pass), an ignored file must
// stay out, and a path the index lists but the work tree no longer has must not crash the run.

test('an untracked new file is listed and fails; a gitignored file is not scanned', () => {
  const root = makeGitRepo({
    '.gitignore': 'ignored/\n',
    [`${BIN_NAME}/clean.js`]: 'const x = 1;\n',
  });
  fs.mkdirSync(path.join(root, 'ignored'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ignored', 'bad.js'), VIOLATION);
  fs.writeFileSync(path.join(root, BIN_NAME, 'new.js'), VIOLATION);
  const r = runLintListed(root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`${BIN_NAME}/new\\.js:3\\b`));
  assert.doesNotMatch(r.out, /ignored\/bad\.js/, r.out);
});

test('a tracked file deleted from the work tree is listed and does not crash', () => {
  const root = makeGitRepo({
    [`${BIN_NAME}/gone.js`]: VIOLATION,
    [`${BIN_NAME}/stays.js`]: 'const y = 2;\n',
  });
  fs.rmSync(path.join(root, BIN_NAME, 'gone.js'));
  const r = runLintListed(root);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /repo-root-join-lint: ok \(/);
  assert.doesNotMatch(r.out, /gone\.js/, r.out);
});

test('a file listed twice is scanned once (index plus untracked listing)', () => {
  const root = makeGitRepo({ [`${BIN_NAME}/clean.js`]: 'const x = 1;\n' });
  fs.writeFileSync(path.join(root, BIN_NAME, 'new.js'), VIOLATION);
  git(root, ['add', '-N', `${BIN_NAME}/new.js`]); // intent-to-add: the index AND the work tree name it
  const r = runLintListed(root);
  assert.equal(r.status, 1, r.out);
  assert.equal(r.out.match(new RegExp(`${BIN_NAME}/new\\.js:3`, 'g')).length, 1, r.out);
});

// A current-body lexical fixture: aliases and dirname recover from a real bound plan, never an archive.
function logicalJoinFixture() {
  const entry = 'tests/split-origin.test.js';
  const layout = 'tests/split-origin.test';
  const part = layout + '/init/01.js';
  const state = layout + '/state.js';
  const root = makeRepo({});
  const header = "const S = require('../state');\n\n";
  const body = [
    "S.INTEGRATION_REPO_ROOT = path.resolve(S.__dirname, '..');",
    "path.resolve(S.__dirname, '..', '" + BIN_NAME + "', 'one.js');",
    "path.join(S.INTEGRATION_REPO_ROOT, '" + BIN_NAME + "', 'two.js');",
    "path.join(S.INTEGRATION_REPO_ROOT, '" + BIN_NAME + "', 'three.js');",
  ].join('\n') + '\n';
  const plan = { entry, kind: 'cjs', layout: { dir: layout, parts: 'parts', init: 'init', state: 'state.js' },
    state: { bound: ['INTEGRATION_REPO_ROOT'], kinds: { INTEGRATION_REPO_ROOT: 'const' } },
    parts: [], init: [{ id: '01', ranges: [[1, 1], [1, 2], [2, 3], [3, 4]] }] };
  const planText = JSON.stringify(plan);
  const manifestPath = 'lint/split-manifests/' + entry.replace(/\//g, '-') + '.json';
  const planPath = 'lint/split-plans/' + entry.replace(/\//g, '-').replace(/\.js$/, '') + '.json';
  const manifest = { version: 1, entry, kind: 'cjs', state, files: [entry, state, part],
    planSha256: require('node:crypto').createHash('sha256').update(planText).digest('hex') };
  writeFiles(root, {
    [entry]: "// Split entry loader for " + entry + " -- the entry itself keeps no statements.\nconst S = require('./split-origin.test/state');\nS.__require = require;\n",
    [state]: 'module.exports = Object.create(null);\n', [part]: header + body,
    [manifestPath]: JSON.stringify(manifest), [planPath]: planText,
  });
  return { root, entry, part, state, header, body, manifest, manifestPath, planPath };
}

test('logical root joins retain three inherited sites once and judge a fourth current statement', () => {
  const { logicalInputs, scanFile } = require('../tools/repo-root-join-lint');
  const f = logicalJoinFixture();
  const files = [f.entry, f.part, f.state];
  const baseline = 'fixture-baseline.json';
  writeFiles(f.root, { [baseline]: JSON.stringify({ sites: [
    { file: f.entry, base: '__dirname', segment: BIN_NAME, count: 1, keep: 'original fixture site' },
    { file: f.entry, base: 'INTEGRATION_REPO_ROOT', segment: BIN_NAME, count: 2, keep: 'original fixture sites' },
  ] }) });
  assert.equal(runLint(f.root, ['--baseline', path.join(f.root, baseline)]).status, 0);
  const inputs = logicalInputs(f.root, files);
  assert.equal(inputs.size, 2); // logical entry plus separately judged current state
  assert.equal(scanFile(f.entry, inputs.get(f.entry), f.root).length, 3);
  fs.appendFileSync(path.join(f.root, f.part), "path.join(S.INTEGRATION_REPO_ROOT, '" + BIN_NAME + "', 'four.js');\n");
  assert.equal(scanFile(f.entry, logicalInputs(f.root, files).get(f.entry), f.root).length, 4);
  assert.equal(runLint(f.root, ['--baseline', path.join(f.root, baseline)]).status, 1);
});

test('root joins reject orphan ownership and malformed/missing current split artifacts', () => {
  const { logicalInputs } = require('../tools/repo-root-join-lint');
  for (const mutate of [
    (f) => fs.unlinkSync(path.join(f.root, f.manifestPath)),
    (f) => fs.unlinkSync(path.join(f.root, f.planPath)),
    (f) => fs.unlinkSync(path.join(f.root, f.part)),
    (f) => fs.unlinkSync(path.join(f.root, f.entry)),
    (f) => fs.unlinkSync(path.join(f.root, f.state)),
    (f) => {
      fs.unlinkSync(path.join(f.root, f.part));
      writeFiles(f.root, { [f.manifestPath]: JSON.stringify({ ...f.manifest, files: f.manifest.files.filter((file) => file !== f.part) }) });
    },
    (f) => writeFiles(f.root, { [f.manifestPath]: JSON.stringify({ ...f.manifest, files: [...f.manifest.files, f.part] }) }),
    (f) => writeFiles(f.root, { [f.manifestPath]: JSON.stringify({ ...f.manifest, files: [...f.manifest.files, 'extra.js'] }), 'extra.js': '' }),

    (f) => writeFiles(f.root, { [f.manifestPath]: JSON.stringify({ ...f.manifest, planSha256: '0'.repeat(64) }) }),
    (f) => {
      const other = 'tests/other.test.js';
      const bytes = JSON.stringify({ entry: other, kind: 'cjs', layout: { dir: 'tests/split-origin.test', state: 'state.js' }, parts: [], init: [{ id: '01' }] });
      writeFiles(f.root, {
        [other]: 'module.exports = {};',
        ['lint/split-plans/tests-other.test.json']: bytes,
        ['lint/split-manifests/ambiguous.json']: JSON.stringify({ ...f.manifest, entry: other,
          files: [other, f.state, f.part], planSha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex') }),
      });
    },
    (f) => writeFiles(f.root, { [f.part.replace('01.js', 'orphan.js')]: f.header + f.body }),
  ]) {
    const f = logicalJoinFixture();
    mutate(f);
    assert.throws(() => logicalInputs(f.root, [f.entry, f.part, f.state, f.part.replace('01.js', 'orphan.js')]));
  }
});

test('an ordinary foreign sibling remains a separately judged current input', () => {
  const { logicalInputs, scanFile } = require('../tools/repo-root-join-lint');
  const f = logicalJoinFixture();
  const foreign = 'tests/foreign.test.js';
  writeFiles(f.root, { [foreign]: "const REPO_ROOT = path.resolve(__dirname, '..');\npath.join(REPO_ROOT, '" + BIN_NAME + "', 'foreign.js');\n" });
  const inputs = logicalInputs(f.root, [f.entry, f.part, foreign]);
  assert.equal(inputs.size, 3);
  assert.equal(scanFile(foreign, inputs.get(foreign), f.root).length, 1);
  assert.equal(runLint(f.root).status, 1);
});

test('unmarked hand-assembled modules retain their ordinary raw scan without a directory skip', () => {
  const { logicalInputs, scanFile } = require('../tools/repo-root-join-lint');
  const file = 'legacy/init/01.js';
  const root = makeRepo({ [file]: "const S = require('../state');\npath.join(S.REPO_ROOT, '" + BIN_NAME + "', 'legacy.js');\n" });
  const inputs = logicalInputs(root, [file]);
  assert.equal(inputs.size, 1);
  assert.equal(scanFile(file, inputs.get(file), root).length, 1);
});

test('a standalone virtual fixture stamp is raw source, never a repository ownership claim', () => {
  const { logicalInputs } = require('../tools/repo-root-join-lint');
  const file = 'samples/app/entry.js';
  const root = makeRepo({ [file]: "// Split entry loader for app/entry.js -- the entry itself keeps no statements.\nconst S = require('./entry/state');\nS.__require = require;\n" });
  assert.equal(logicalInputs(root, [file]).get(file).includes('S.__require'), true);
});

test('current loader and state joins are not discarded by logical ownership grouping', () => {
  for (const target of ['entry', 'state']) {
    const f = logicalJoinFixture();
    const baseline = 'fixture-baseline.json';
    writeFiles(f.root, { [baseline]: JSON.stringify({ sites: [
      { file: f.entry, base: '__dirname', segment: BIN_NAME, count: 1 },
      { file: f.entry, base: 'INTEGRATION_REPO_ROOT', segment: BIN_NAME, count: 2 },
    ] }) });
    const walk = target === 'entry' ? "'..'" : "'..', '..'";
    fs.appendFileSync(path.join(f.root, f[target]), "\nconst EXTRA_ROOT = path.resolve(__dirname, " + walk + ");\npath.join(EXTRA_ROOT, '" + BIN_NAME + "', 'new-current.js');\n");
    assert.equal(runLint(f.root, ['--baseline', path.join(f.root, baseline)]).status, 1, target);
  }
});

test('an independent shared-state helper is raw judged until it makes an unowned lexical join', () => {
  const { logicalInputs, scanFile } = require('../tools/repo-root-join-lint');
  const f = logicalJoinFixture();
  const helper = f.part.replace('01.js', 'standalone.js');
  const ordinary = "const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');\npath.join(REPO_ROOT, '" + BIN_NAME + "', 'ordinary.js');\n";
  writeFiles(f.root, { [helper]: f.header + 'S.describe(function standalone() {});\n' + ordinary });
  const inputs = logicalInputs(f.root, [helper]);
  assert.equal(inputs.has(helper), true);
  assert.equal(scanFile(helper, inputs.get(helper), f.root).length, 1);
  fs.appendFileSync(path.join(f.root, helper), "path.join(S.__dirname, '..', '" + BIN_NAME + "', 'unowned.js');\n");
  assert.throws(() => logicalInputs(f.root, [helper]), /missing split owner manifest/);
});

// A canonical browser-classic V3 family, produced by the real analyzer/planner/emitter (never a
// hand-written manifest). Its source spells one repo-root join that the logical view must retain.
function classicV3Fixture() {
  const { analyzeClassic, planClassic } = require('../tools/split-file/analyze-browser-classic');
  const { emitClassicBatch } = require('../tools/split-file/emit-browser-classic');
  const { sha256 } = require('../tools/split-file/browser-common');
  const { classicPlanPath } = require('../tools/logical-classic-source');
  const { sortValue } = require('../tools/split-file');
  const entry = 'public/js/classic.js';
  const source = "var value = 1;\nfunction join() { return path.join(__dirname, '..', '..', "
    + JSON.stringify(BIN_NAME) + ", 'run.js'); }\nfunction read() { return value; }\n";
  const model = analyzeClassic(source, { entry });
  const planned = planClassic(model, { entry, target: 3, cap: 1200 });
  const planBytes = `${JSON.stringify(sortValue(planned), null, 2)}\n`;
  const batch = emitClassicBatch({ families: [{ source, model, plan: planned, planSha256: sha256(planBytes), planBytes }] });
  const root = fs.realpathSync(makeRepo({}));
  const written = new Map(batch.files);
  written.set(classicPlanPath(entry), planBytes);
  for (const [file, text] of written) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, { mode: 0o644 });
    fs.chmodSync(path.join(root, file), 0o644);
  }
  const manifest = batch.manifests.get(entry);
  const manifestPath = 'lint/split-manifests/' + require('../tools/split-file/emit-cjs').slugFor(entry) + '.json';
  return { root, entry, source, manifest, manifestPath, planPath: classicPlanPath(entry), members: manifest.sourceMembers };
}

test('browser-classic v3 members retain one original logical join scope', () => {
  const { logicalInputs, scanFile } = require('../tools/repo-root-join-lint');
  const f = classicV3Fixture();
  assert.ok(f.members.length > 1);
  const inputs = logicalInputs(f.root, f.manifest.files);
  assert.deepEqual([...inputs.keys()], [f.entry]);
  const expected = scanFile(f.entry, f.source, f.root);
  assert.equal(expected.length, 1);
  assert.deepEqual(scanFile(f.entry, inputs.get(f.entry), f.root), expected);
  const r = runLint(f.root);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`public/js/classic\\.js:2\\b`));
});

test('browser-classic v3 root joins refuse stale, malformed, reordered, duplicate and changed ownership', () => {
  const { logicalInputs } = require('../tools/repo-root-join-lint');
  const rewrite = (f, patch) => fs.writeFileSync(path.join(f.root, f.manifestPath), JSON.stringify({ ...f.manifest, ...patch }, null, 2) + '\n');
  const mutations = {
    'stale-plan-sha': (f) => rewrite(f, { planSha256: '0'.repeat(64) }),
    'stale-plan-bytes': (f) => fs.appendFileSync(path.join(f.root, f.planPath), '\n'),
    'malformed-role': (f) => rewrite(f, { entryRole: 'physical' }),
    'malformed-version': (f) => rewrite(f, { version: 2 }),
    'missing-member': (f) => fs.unlinkSync(path.join(f.root, f.members[1])),
    'missing-descriptor': (f) => fs.unlinkSync(path.join(f.root, f.entry)),
    'missing-plan': (f) => fs.unlinkSync(path.join(f.root, f.planPath)),
    'dropped-member-claim': (f) => rewrite(f, { files: f.manifest.files.filter((file) => file !== f.members[1]),
      sourceMembers: f.members.filter((file) => file !== f.members[1]) }),
    'reordered-membership': (f) => rewrite(f, { files: [f.entry, ...[...f.members].reverse()], sourceMembers: [...f.members].reverse() }),
    'duplicate-member': (f) => rewrite(f, { files: [...f.manifest.files, f.members[0]] }),
    'extra-member': (f) => { writeFiles(f.root, { 'public/js/classic/parts/99.js': 'var x;\n' });
      rewrite(f, { files: [...f.manifest.files, 'public/js/classic/parts/99.js'] }); },
    'duplicate-owner': (f) => fs.copyFileSync(path.join(f.root, f.manifestPath), path.join(f.root, 'lint/split-manifests/zz-copy.json')),
    'noncanonical-owner-name': (f) => fs.renameSync(path.join(f.root, f.manifestPath), path.join(f.root, 'lint/split-manifests/zz-classic.json')),
    'changed-member-bytes': (f) => fs.appendFileSync(path.join(f.root, f.members[0]), 'var changed = 1;\n'),
    'changed-descriptor-bytes': (f) => fs.appendFileSync(path.join(f.root, f.entry), '\n'),
    'executable-mode': (f) => fs.chmodSync(path.join(f.root, f.members[0]), 0o755),
    'symlink-member': (f) => {
      const file = path.join(f.root, f.members[0]);
      fs.renameSync(file, file + '.real');
      fs.symlinkSync(path.basename(file) + '.real', file);
    },
    'outside-root-member': (f) => {
      const file = path.join(f.root, f.members[0]);
      const outside = makeRepo({ 'copy.js': fs.readFileSync(file, 'utf8') });
      fs.unlinkSync(file);
      fs.symlinkSync(path.join(outside, 'copy.js'), file);
    },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const f = classicV3Fixture();
    mutate(f);
    assert.throws(() => logicalInputs(f.root, f.manifest.files), undefined, name);
  }
});

test('browser-classic v3 tagged members and descriptors without an owner are not ordinary source', () => {
  const { logicalInputs } = require('../tools/repo-root-join-lint');
  for (const file of ['entry', 'member']) {
    const f = classicV3Fixture();
    fs.unlinkSync(path.join(f.root, f.manifestPath));
    const target = file === 'entry' ? f.entry : f.members[1];
    assert.throws(() => logicalInputs(f.root, [target]), /missing split owner manifest/, file);
  }
  for (const header of ['// @split-classic-member v9 public/js/x.js 1\n', '// @split-classic-entry v2 served-classic-program\n',
    '// @split-classic-other v3\n']) {
    const root = makeRepo({ 'public/js/x/parts/01.js': header + "path.join(__dirname, '" + BIN_NAME + "');\n" });
    assert.throws(() => logicalInputs(root, ['public/js/x/parts/01.js']), /split owner manifest|classic split header/, header);
  }
 // An ordinary file that merely mentions the reserved tag later is still raw scanned.
  const root = makeRepo({ 'public/js/plain.js': "// note: @split-classic-member v3 is reserved\nconst REPO_ROOT = path.resolve(__dirname, '..', '..');\npath.join(REPO_ROOT, '" + BIN_NAME + "', 'x.js');\n" });
  assert.equal(logicalInputs(root, ['public/js/plain.js']).size, 1);
});

// The CTM server entry is a split: the lint's own logical view reassembles its fragments, so a
// literal repo-root join spelled in any of them is judged here, against the real tree's layout. The
// entry's path comes from the layout table, and every input the split reports is scanned -- the
// separately judged state file is one of them, and a join that moved there must not disappear.
test('the ctm server entry carries no literal repo-root join', () => {
  const { logicalInputs, scanFile } = require('../tools/repo-root-join-lint');
  const entry = `${CTM_DIR}/server.js`;
  const inputs = logicalInputs(ROOT, [entry]);
  assert.ok(inputs.size >= 1, 'the entry resolves to at least its own logical program');
  for (const [file, source] of inputs) assert.deepEqual(scanFile(file, source, ROOT), [], file);
});

// ---------------------------------------------------------------------------------------------
// The writer (`--print` / `--write`): a downward-only rewrite of the ledger from a fresh scan.
// ---------------------------------------------------------------------------------------------

// The writer, spawned with the raw flag argv. stdout and stderr are kept SEPARATE: the refusal
// contract is "nothing on stdout", which a merged stream could not prove.
function runWriter(root, args) {
  const res = spawnSync(process.execPath, [LINT, '--root', root, ...args], { encoding: 'utf8' });
  return { status: res.status, out: res.stdout, err: res.stderr };
}

// The index positions where two texts differ line for line, so a test can name the ONE changed line.
function differingLines(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  const diffs = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if (a[i] !== b[i]) diffs.push({ before: a[i], after: b[i] });
  return diffs;
}

// A committed fixture repo whose file carries a 1-site key (BIN_NAME) and a 2-site key (AGENT_DIR,
// two sites), plus a ledger whose third row names a key with NO live sites. The writer scans the tree
// through git (`listFiles`), so the fixture has to be a real work tree.
function writerFixture() {
  const file = 'src/joins.js';
  const repoRoot = "const REPO_ROOT = path.resolve(__dirname, '..');";
  const body = (agentSites) => [
    "const path = require('path');",
    repoRoot,
    `const a = path.join(REPO_ROOT, '${BIN_NAME}', 'one.js');`,
    ...agentSites.map((n) => `const b${n} = path.join(REPO_ROOT, '${AGENT_DIR}', '${n}.js');`),
    '',
  ].join('\n');
  const root = makeGitRepo({ [file]: body([1, 2]) });
  const doc = { version: 1, sites: [
    { file, base: 'REPO_ROOT', segment: BIN_NAME, count: 1, keep: 'A reason' },
    { file, base: 'REPO_ROOT', segment: AGENT_DIR, count: 2, keep: 'B reason' },
    { file: 'src/gone.js', base: 'REPO_ROOT', segment: BIN_NAME, count: 1, keep: 'C reason' },
  ] };
  const ledger = path.join(root, 'ledger.json');
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  fs.writeFileSync(ledger, text);
  return { root, file, ledger, doc, text, body };
}

test('writer --print lowers stale rows and leaves every other row byte-identical', () => {
  const f = writerFixture();
  const printed = runWriter(f.root, ['--baseline', f.ledger, '--print']);
  assert.equal(printed.status, 0, printed.err);
  assert.match(printed.err, /3 row\(s\) read/, printed.err);
  const out = JSON.parse(printed.out);
  assert.deepEqual(out.sites[0], f.doc.sites[0]); // A: live 1 === recorded 1, unchanged
  assert.deepEqual(out.sites[1], f.doc.sites[1]); // B: live 2 === recorded 2, unchanged
  assert.deepEqual(out.sites[2], { ...f.doc.sites[2], count: 0 }); // C: no live sites -> count 0, keep intact
  const diffs = differingLines(f.text, printed.out);
  assert.equal(diffs.length, 1, JSON.stringify(diffs));
  assert.equal(diffs[0].before.trim(), '"count": 1,');
  assert.equal(diffs[0].after.trim(), '"count": 0,');

 // Drop one of B's sites: B is now stale-high and lowers to 1 (keep and every other line unchanged).
  fs.writeFileSync(path.join(f.root, f.file), f.body([1]));
  const again = runWriter(f.root, ['--baseline', f.ledger, '--print']);
  assert.equal(again.status, 0, again.err);
  const out2 = JSON.parse(again.out);
  assert.equal(out2.sites[1].count, 1);
  assert.equal(out2.sites[1].keep, 'B reason');
  assert.equal(differingLines(f.text, again.out).filter((d) => /"count"/.test(d.before || '')).length, 2);
});

test('writer refuses growth: an unrecorded key, and a row below its live count', () => {
  const repoRoot = "const REPO_ROOT = path.resolve(__dirname, '..');";
 // (a) a live site whose key no row records.
  const fileA = 'src/new.js';
  const rootA = makeGitRepo({ [fileA]: ["const path = require('path');", repoRoot, `path.join(REPO_ROOT, '${BIN_NAME}', 'x.js');`, ''].join('\n') });
  const ledgerA = path.join(rootA, 'ledger.json');
  const textA = `${JSON.stringify({ version: 1, sites: [] }, null, 2)}\n`;
  fs.writeFileSync(ledgerA, textA);
  const ra = runWriter(rootA, ['--baseline', ledgerA, '--print']);
  assert.equal(ra.status, 2, ra.out + ra.err);
  assert.equal(ra.out, ''); // nothing emitted on stdout
  assert.match(ra.err, /src\/new\.js/);
  assert.match(ra.err, new RegExp(BIN_NAME));

 // (b) a row recorded at 1 with two live sites.
  const fileB = 'src/grew.js';
  const rootB = makeGitRepo({ [fileB]: ["const path = require('path');", repoRoot,
    `path.join(REPO_ROOT, '${AGENT_DIR}', 'one.js');`, `path.join(REPO_ROOT, '${AGENT_DIR}', 'two.js');`, ''].join('\n') });
  const ledgerB = path.join(rootB, 'ledger.json');
  const textB = `${JSON.stringify({ version: 1, sites: [
    { file: fileB, base: 'REPO_ROOT', segment: AGENT_DIR, count: 1, keep: 'k' },
  ] }, null, 2)}\n`;
  fs.writeFileSync(ledgerB, textB);
  const rb = runWriter(rootB, ['--baseline', ledgerB, '--print']);
  assert.equal(rb.status, 2, rb.out + rb.err);
  assert.equal(rb.out, '');
  assert.match(rb.err, /src\/grew\.js/);
  assert.match(rb.err, new RegExp(AGENT_DIR));
 // --write on (b) refuses too, and leaves the ledger byte-identical.
  const rw = runWriter(rootB, ['--baseline', ledgerB, '--write']);
  assert.equal(rw.status, 2, rw.out + rw.err);
  assert.equal(fs.readFileSync(ledgerB, 'utf8'), textB);
});

test('writer --write round-trips: the lowered ledger passes the check and a second write is a no-op', () => {
  const f = writerFixture();
  const w = runWriter(f.root, ['--baseline', f.ledger, '--write']);
  assert.equal(w.status, 0, w.err);
  assert.equal(w.out, '');
  assert.match(w.err, /wrote /);
  const onDisk = fs.readFileSync(f.ledger, 'utf8');
  const parsed = JSON.parse(onDisk);
  assert.equal(parsed.sites[2].count, 0);
  assert.equal(parsed.sites[2].keep, 'C reason');
  assert.equal(runLint(f.root, ['--baseline', f.ledger]).status, 0, 'the CHECK passes the lowered ledger');
  const w2 = runWriter(f.root, ['--baseline', f.ledger, '--write']);
  assert.equal(w2.status, 0, w2.err);
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), onDisk, 'a second write is a byte-level no-op');
});

test('writer flag misuse is refused with exit 2, no output and no write', () => {
  const f = writerFixture();
  const before = fs.readFileSync(f.ledger, 'utf8');
  for (const args of [
    ['--baseline', f.ledger, '--print', '--write'],
    ['--print'],
    ['--baseline', f.ledger, '--print', '--', f.file],
  ]) {
    const r = runWriter(f.root, args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.out}${r.err}`);
    assert.equal(r.out, '', `${args.join(' ')} wrote stdout`);
    assert.match(r.err, /repo-root-join-lint:/, args.join(' '));
    assert.equal(fs.readFileSync(f.ledger, 'utf8'), before, args.join(' '));
  }
});

test('a repo-root literal join is red against an empty baseline and green once resolved', () => {
  const file = 'src/red.js';
  const root = makeGitRepo({ [file]: [
    "const path = require('path');",
    "const REPO_ROOT = path.resolve(__dirname, '..');",
    `const gate = path.join(REPO_ROOT, '${BIN_NAME}', 'test-gate.sh');`,
    '',
  ].join('\n') });
  const ledger = path.join(root, 'empty.json');
  fs.writeFileSync(ledger, `${JSON.stringify({ version: 1, sites: [] }, null, 2)}\n`);
  assert.equal(runLint(root, ['--baseline', ledger]).status, 1, 'the literal join is red');
  fs.writeFileSync(path.join(root, file), [
    "const path = require('path');",
    "const { binScript } = require('../packages/shared/repo-root');",
    "const REPO_ROOT = path.resolve(__dirname, '..');",
    "const gate = binScript('test-gate.sh', __dirname, { root: REPO_ROOT });",
    '',
  ].join('\n'));
  assert.equal(runLint(root, ['--baseline', ledger]).status, 0, 'the resolver form is green');
});
