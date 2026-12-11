'use strict';
// @test-inputs: ../tools/fixture-tree-copy-lint.js
// @test-inputs: ../lint/fixture-tree-copy-baseline.json ../lint/split-plans/tests-integration-test-runner-adapter-spawn.test.json ../lint/split-manifests/tests-integration-test-runner-adapter-spawn.test.js.json
// @test-inputs: ./test-runner-adapter-spawn.test.js ./test-runner-adapter-spawn.test/state.js ./test-runner-adapter-spawn.test/parts/01-killed-bundle.js
// @test-inputs: ./test-runner-adapter-spawn.test/parts/02-with-private.js ./test-runner-adapter-spawn.test/parts/03-wait-for.js ./test-runner-adapter-spawn.test/parts/04-gate-producer.js
// @test-inputs: ./test-runner-adapter-spawn.test/init/01.js ./test-runner-adapter-spawn.test/init/02.js ./test-runner-adapter-spawn.test/init/03.js
// @test-inputs: ./test-runner-adapter-spawn.test/init/04.js ./test-runner-adapter-spawn.test/init/05.js ./test-runner-adapter-spawn.test/init/06.js
// @test-inputs: ./test-runner-adapter-spawn.test/init/07.js ./test-runner-adapter-spawn.test/init/08.js

// The fixture-tree copy ratchet. Tests for
// tools/fixture-tree-copy-lint.js: every fixture is a real index-backed
// git repo in a temp dir (the lint enumerates with `git ls-files`), so this is the integration-tier home
// for the ratchet's matching rules. The real-repo run is read-only.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { binScript, resolveRepoRoot } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { browserSplitFixture } = require('../tests/helpers/browser-split-fixture');

const LINT = binScript('fixture-tree-copy-lint.js', __dirname);
const REPO_ROOT = resolveRepoRoot(__dirname);

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

function writeFiles(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

// A real (index-backed) fixture repo: files are written and staged, so the lint's own
// `git ls-files` sees them. No commit is needed -- the lint reads file CONTENT from disk and only
// the file LIST from the index.
function makeRepo(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-tree-copy-lint-')));
  tmpRoots.push(root);
  writeFiles(root, files);
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  return root;
}

function runLint(root, args = []) {
  const result = spawnSync(process.execPath, [LINT, '--root', root, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// A fixture tree with a `tools/` of `binCount` tracked files and a `small/` of 3, plus whatever
// extra files the caller passes. The fixture source is built as data (never as this file's own
// source text) so the lint does not scan its own test.
function dirFiles(prefix, count) {
  const files = {};
  for (let index = 0; index < count; index += 1) files[`${prefix}/f${index}.js`] = 'module.exports = 0;\n';
  return files;
}

// `tests/a.test.js` with the calls laid out at fixed line numbers (see the assertions below).
const A_TEST = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const REPO_ROOT = path.join(__dirname, '..');",
  '',
  'function copy(dst) {',
  "  fs.cpSync(path.join(REPO_ROOT, 'bin'), dst, { recursive: true });",
  "  fs.cpSync(path.join(REPO_ROOT, 'small'), dst, { recursive: true });",
  '  fs.cpSync(REPO_ROOT, dst, { recursive: true });',
  "  // fs.cpSync(path.join(REPO_ROOT, 'bin'), dst, { recursive: true });",
  '  const quoted = "fs.cpSync(path.join(REPO_ROOT, \'bin\'), dst, { recursive: true })";',
  '  return quoted;',
  '}',
  'module.exports = { copy };',
  '',
].join('\n');

function baseFixture(extra = {}) {
  return {
    ...dirFiles('bin', 101),
    ...dirFiles('small', 3),
    'tests/a.test.js': A_TEST,
    ...extra,
  };
}

test('--report finds the >100-file join and the bare root, but not the small dir, comment or string', () => {
  const root = makeRepo(baseFixture());
  const result = runLint(root, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  const hits = result.stdout.split('\n').filter(line => /:\d+$/.test(line.trim())).map(line => line.trim());
  assert.deepEqual(hits, ['tests/a.test.js:7', 'tests/a.test.js:9'], result.stdout);
  assert.match(result.stdout, /2 finding\(s\) in 1 file\(s\)/);
});

test('REPO_BIN resolves under tools/: a join into a >100-file bin subdir is a finding, a small one is not', () => {
  const B_TEST = [
    "'use strict';",
    "const fs = require('node:fs');",
    "const REPO_BIN = require('node:path').join(__dirname, '..', 'bin');",
    "fs.cpSync(require('node:path').join(REPO_BIN, 'tool'), 'x', { recursive: true });",
    "fs.cpSync(require('node:path').join(REPO_BIN, 'tiny'), 'y', { recursive: true });",
    '',
  ].join('\n').replace(/require\('node:path'\)\.join/g, 'path.join');
  const root = makeRepo({ ...dirFiles('bin/tool', 101), ...dirFiles('bin/tiny', 2), 'tests/b.test.js': B_TEST });
  const result = runLint(root, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  const hits = result.stdout.split('\n').filter(line => /:\d+$/.test(line.trim())).map(line => line.trim());
  assert.deepEqual(hits, ['tests/b.test.js:4'], result.stdout);
});

test('a matching baseline exits 0; a third finding exits 1 and names file:line; removing one prints can tighten', () => {
  const root = makeRepo(baseFixture());
  const baseline = path.join(root, 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify({ 'tests/a.test.js': 2 }));

  const ok = runLint(root, ['--baseline', baseline]);
  assert.equal(ok.status, 0, ok.stderr);

  // A third whole-tree copy, on its own line.
  const withThird = `${A_TEST}fs.cpSync(REPO_ROOT, 'elsewhere', { recursive: true });\n`;
  fs.writeFileSync(path.join(root, 'tests/a.test.js'), withThird);
  const grown = runLint(root, ['--baseline', baseline]);
  assert.equal(grown.status, 1, grown.stdout);
  assert.match(grown.stderr, /tests\/a\.test\.js:15/);
  assert.match(grown.stderr, /copyFixtureClosure/);

  // Drop one of the two baselined calls: 1 < 2 -> exit 0 and a tighten line.
  const withOne = A_TEST.replace("  fs.cpSync(REPO_ROOT, dst, { recursive: true });\n", '');
  fs.writeFileSync(path.join(root, 'tests/a.test.js'), withOne);
  const shrunk = runLint(root, ['--baseline', baseline]);
  assert.equal(shrunk.status, 0, shrunk.stderr);
  assert.match(shrunk.stdout, /can tighten: tests\/a\.test\.js 2 -> 1/);
});

test('a new file with a finding that is absent from the baseline exits 1', () => {
  const root = makeRepo({
    ...dirFiles('bin', 101),
    'tests/a.test.js': A_TEST,
    'tests/b.test.js': "const REPO_ROOT = 1;\nfs.cpSync(REPO_ROOT, dst);\n",
  });
  const baseline = path.join(root, 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify({ 'tests/a.test.js': 2 }));
  const result = runLint(root, ['--baseline', baseline]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /tests\/b\.test\.js: 1 finding\(s\), missing from the baseline/);
  assert.match(result.stderr, /tests\/b\.test\.js:2/);
});

test('--write-baseline writes sorted JSON that round-trips to exit 0', () => {
  const root = makeRepo({
    ...dirFiles('bin', 101),
    'tests/a.test.js': A_TEST,
    // A second file with a finding, staged after the first so the sorted-key assertion is real.
    'tests/b.test.js': "const REPO_ROOT = 1;\nfs.cpSync(REPO_ROOT, dst);\n",
  });
  const baseline = path.join(root, 'lint', 'fixture-tree-copy-baseline.json');
  const written = runLint(root, ['--write-baseline', '--baseline', baseline]);
  assert.equal(written.status, 0, written.stderr);

  const parsed = JSON.parse(fs.readFileSync(baseline, 'utf8'));
  assert.deepEqual(Object.keys(parsed), ['tests/a.test.js', 'tests/b.test.js']);
  assert.deepEqual(parsed, { 'tests/a.test.js': 2, 'tests/b.test.js': 1 });

  const roundTrip = runLint(root, ['--baseline', baseline]);
  assert.equal(roundTrip.status, 0, roundTrip.stderr);
  assert.match(roundTrip.stdout, /ok/);
});

// Bind applicability to this fixture's actual copy expressions, independently of the lint's
// matcher/counting code. A carried entry alone does not prove its literal target is still large.
function adapterCopyExpectations(root, entry) {
  const { logicalInputs } = require('../tools/repo-root-join-lint');
  const { parseSource } = require('../tools/forwarded-require-sites');
  const source = logicalInputs(root, [entry]).get(entry);
  assert.equal(typeof source, 'string', 'adapter logical ownership must resolve');
  const ast = parseSource(source);
  assert.ok(ast, 'adapter logical copy inventory must parse');
  const targets = [];
  const closures = [];
  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.type === 'Identifier' && callee.name === 'copyFixtureClosure') closures.push(node);
      const property = callee.type === 'MemberExpression'
        ? (callee.computed ? callee.property.value : callee.property.name) : callee.name;
      if (['cp', 'cpSync'].includes(property)) {
        assert.equal(callee.type, 'MemberExpression', 'unknown adapter copy alias');
        assert.equal(callee.computed, false, 'unknown computed adapter copy');
        assert.equal(callee.object.name, 'fs', 'unknown adapter copy receiver');
        assert.equal(callee.property.name, 'cpSync', 'unknown adapter copy operation');
        const join = node.arguments[0];
        assert.equal(join?.type, 'CallExpression', 'unknown adapter copy source');
        assert.equal(join.callee.type, 'MemberExpression');
        assert.equal(join.callee.computed, false);
        assert.equal(join.callee.object.name, 'path');
        assert.equal(join.callee.property.name, 'join');
        assert.equal(join.arguments[0]?.type, 'Identifier');
        assert.equal(join.arguments[0].name, 'REPO_ROOT');
        const segments = join.arguments.slice(1).map((arg) => {
          if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value;
          assert.equal(arg.type, 'Identifier', 'unknown adapter copy target');
          assert.equal(arg.name, 'REPO_BIN_DIR', 'unknown adapter copy target');
          return '$REPO_BIN_DIR';
        });
        const target = segments.join('/');
        const isFile = target === 'tests/helpers/logical-mutation-guard.js';
        assert.equal(node.arguments.length, isFile ? 2 : 3);
        if (!isFile) {
          const options = node.arguments[2];
          assert.equal(options.type, 'ObjectExpression');
          assert.ok(options.properties.some((prop) => prop.type === 'Property'
            && !prop.computed && prop.key.name === 'recursive' && prop.value.value === true));
        }
        targets.push(target);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  // Unknown/new copy targets are a contract failure, never an applicability exemption.
  assert.deepEqual(targets.slice().sort(), [
    '$REPO_BIN_DIR', '$REPO_BIN_DIR',
    'tests/helpers/logical-mutation-guard.js',
  ].sort(), 'adapter copy-target inventory changed; review the expected finding contract');
  const tracked = git(root, ['ls-files', '-z']).split('\0').filter(Boolean);
  assert.equal(closures.length, 2, 'both recipes must use the sanctioned bounded closure copy');
  for (const call of closures) {
    assert.equal(call.arguments.length, 1);
    const options = call.arguments[0];
    assert.equal(options.type, 'ObjectExpression');
    assert.ok(options.properties.every((prop) => prop.type === 'Property' && !prop.computed));
    assert.deepEqual(options.properties.map((prop) => prop.key.name).sort(), ['destRoot', 'entries', 'sourceRoot']);
    const get = (key) => options.properties.find((prop) => prop.key.name === key).value;
    assert.equal(get('sourceRoot').name, 'REPO_ROOT');
    assert.equal(get('destRoot').name, 'root');
    const entries = get('entries');
    assert.equal(entries.type, 'ArrayExpression');
    const expressions = entries.elements.map((node) => {
      assert.equal(node.type, 'CallExpression');
      assert.equal(node.callee.type, 'MemberExpression');
      assert.equal(node.callee.object.name, 'path');
      assert.equal(node.callee.computed, false);
      assert.equal(node.callee.property.name, 'join');
      assert.equal(node.arguments[0].type, 'Identifier');
      return [node.arguments[0].name, ...node.arguments.slice(1).map((arg) => {
        assert.equal(arg.type, 'Literal');
        assert.equal(typeof arg.value, 'string');
        return arg.value;
      })];
    });
    assert.deepEqual(expressions, [
      ['REPO_BIN_DIR', 'with-test-slots.js'], ['REPO_BIN_DIR', 'test-runner-adapter.js'],
      ['repoSharedDir', 'sandbox-cli-env.js'], ['repoSharedDir', 'network', 'external-network-guard.js'],
      ['repoSharedDir', 'live-data-shield.cjs'],
    ], 'unknown fixture closure entry or broad directory copy');
  }
  const sharedTarget = require('../tools/lib-repo-layout').projectDirs(root)['shared-storage'];
  assert.equal(typeof sharedTarget, 'string', 'the real tree owns its shared package');
  const scriptDir = path.relative(root, path.dirname(binScript('with-test-slots.js', __dirname, { root })));
  const entries = [path.join(scriptDir, 'with-test-slots.js'), path.join(scriptDir, 'test-runner-adapter.js'),
    path.join(sharedTarget, 'sandbox-cli-env.js'), path.join(sharedTarget, 'network', 'external-network-guard.js'),
    path.join(sharedTarget, 'live-data-shield.cjs')];
  assert.ok(entries.every((entry) => tracked.includes(entry)), 'closure entries must be real tracked files');
  const closure = require('../tests/helpers/fixture-tree').requireClosure(root, entries);
  const sharedFiles = closure.filter((file) => file.startsWith(sharedTarget + '/'));
  assert.ok(sharedFiles.length > 0 && sharedFiles.length <= 100,
    'the replacement must copy a small require closure, not hide a whole shared tree');
  // The two literal whole-shared copies are gone. Their positive controls remain; see
  // the canonical split cases above/below; the grandfather ceiling is never edited here.
  return { targets, sharedTarget, copiedSharedFiles: sharedFiles.length, expectedFindings: 0 };
}

// The full-repo run (under 10 s) is a wall-clock budget, which test-timing-lint
// refuses in this tier: it is measured by hand instead of asserted here.
test('the real repo reports the known sites and omits the converted ones', () => {
  const result = spawnSync(process.execPath, [LINT, '--report'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /packages\/ctm\/tests-integration\/approval-delivery-truth-lint\.test\.js:\d+/);
  // The known sites are the lint's own grandfather ledger (lint/fixture-tree-copy-baseline.json),
  // restricted to the files THIS tree actually has. The adapter fixture additionally binds its
  // actual literal copy targets: export may relocate the directory without rewriting that literal.
  // Some ledger rows are TOOLS-ONLY -- its export-engine `*.test.js` rows name the sync engine's own
  // tests, and the export routing registry's engine rule keeps the engine, its tools/lib/ and its
  // tests in the tools checkout -- so the OSS export carries none of them and its lint can report no
  // site in one. (The `packages/ctm...` row above keeps its own literal line because the
  // export re-spells it to `packages/ctm/...`, a path the ledger does not carry.)
  const ledger = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'lint', 'fixture-tree-copy-baseline.json'), 'utf8'));
  const carried = Object.keys(ledger).filter((rel) => fs.existsSync(path.join(REPO_ROOT, rel)));
  assert.ok(carried.length > 0, 'the site ledger names no file this tree carries');
  for (const rel of carried) {
    if (rel === 'tests-integration/test-runner-adapter-spawn.test.js') {
      const expected = adapterCopyExpectations(REPO_ROOT, rel);
      const prefix = rel + ':';
      const sites = out.split('\n').map((line) => line.trim())
        .filter((line) => line.startsWith(prefix) && /^\d+(?: \[logical\])?$/.test(line.slice(prefix.length)));
      assert.equal(sites.length, expected.expectedFindings,
        `adapter closure copies ${expected.copiedSharedFiles} shared files under ${expected.sharedTarget}: ${out}`);
    } else {
      assert.match(out, new RegExp(`${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\d+`), `expected a reported site in ${rel}`);
    }
  }
  assert.doesNotMatch(out, /tests-integration\/nightly-worktree-lifecycle\.test\.js/);
  assert.doesNotMatch(out, /tests-integration\/release-repair-policy\.test\.js/);
});

// Produce the layout through the shipped analyzer/planner/emitter; no hand-written generated
// positive fixture can certify the namespace normalization this regression depends on.
function splitCopyFixture({ third = false } = {}) {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const { emitCjs } = require('../tools/split-file/emit-cjs');
  const { planPathFor, planSlug } = require('../tools/logical-source');
  const entry = 'tests/a.test.js';
  const source = "const { test } = require('node:test');\n" + A_TEST.replace(
    "  return quoted;", (third ? '  fs.cpSync(REPO_ROOT, dst, { recursive: true });\n' : '') + '  return quoted;');
  const model = analyze(source, { kind: 'node-test-shared' });
  assert.deepEqual(model.refusals, []);
  const plan = makePlan(model, { entry, target: 100, cap: 1500, layoutDir: 'tests/a.test' });
  plan.kind = model.kind; // the same kind assignment as the public split-file dispatcher
  const planPath = planPathFor(entry);
  const emitted = emitCjs({ source, model, plan, planPath });
  const manifestPath = 'lint/split-manifests/' + planSlug(entry) + '.json';
  const files = Object.fromEntries(emitted.files);
  files[planPath] = JSON.stringify(plan);
  files[manifestPath] = JSON.stringify(emitted.manifest);
  const root = makeRepo({ ...dirFiles('bin', 101), ...dirFiles('small', 3), ...files });
  const part = [...emitted.files].find(([rel, text]) => rel !== entry && /S\.REPO_ROOT/.test(text))?.[0];
  assert.ok(part, 'the producer must really move the repo-root read to shared state');
  const baseline = path.join(root, 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify({ [entry]: 2 }));
  return { root, entry, part, planPath, manifestPath, manifest: emitted.manifest, baseline };
}

test('a canonical split retains both original copy findings once under the unchanged logical baseline', () => {
  const f = splitCopyFixture();
  const report = runLint(f.root, ['--report']);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /2 finding\(s\) in 1 file\(s\)/);
  const hits = report.stdout.split('\n').filter((line) => /:\d+ \[logical\]$/.test(line.trim()));
  assert.equal(hits.length, 2);
  assert.ok(hits.every((line) => line.trim().startsWith(f.entry + ':')), report.stdout);
  const checked = runLint(f.root, ['--baseline', f.baseline]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.doesNotMatch(checked.stdout, /can tighten/);
});

test('a newly emitted third copy fails the same logical baseline instead of disappearing in a fragment', () => {
  const f = splitCopyFixture({ third: true });
  const result = runLint(f.root, ['--baseline', f.baseline]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /tests\/a\.test\.js: 3 finding\(s\) exceed the baseline 2/);
  assert.match(result.stderr, /tests\/a\.test\.js:\d+ \[logical\]/);
});

test('copy grouping fails closed on corrupt, missing, hash-mismatched or ambiguous split ownership', () => {
  for (const mutate of [
    (f) => fs.writeFileSync(path.join(f.root, f.manifestPath), '{broken'),
    (f) => fs.unlinkSync(path.join(f.root, f.manifestPath)),
    (f) => fs.unlinkSync(path.join(f.root, f.planPath)),
    (f) => fs.writeFileSync(path.join(f.root, f.manifestPath), JSON.stringify({ ...f.manifest, planSha256: '0'.repeat(64) })),
    (f) => fs.writeFileSync(path.join(f.root, f.manifestPath), JSON.stringify({ ...f.manifest, files: [...f.manifest.files, f.part] })),
    (f) => fs.copyFileSync(path.join(f.root, f.manifestPath), path.join(f.root, path.dirname(f.manifestPath), 'duplicate.json')),
  ]) {
    const f = splitCopyFixture();
    mutate(f);
    const result = runLint(f.root, ['--report']);
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.length > 0, 'invalid ownership must report an error, never a clean zero-count scan');
  }
});

test('copy grouping rejects shadowed or unrelated shared-state roots and leaves foreign S objects ordinary', () => {
  for (const body of [
    'function shadow(S) { S.fs.cpSync(S.REPO_ROOT, dst); }',
    'function shadow(REPO_ROOT) { S.fs.cpSync(S.REPO_ROOT, dst); }',
  ]) {
    const f = splitCopyFixture();
    fs.appendFileSync(path.join(f.root, f.part), '\n' + body + '\n');
    const result = runLint(f.root, ['--report']);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /unproved split copy namespace/);
  }
  const f = splitCopyFixture();
  const file = path.join(f.root, f.part);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/const S = require\([^\n]+\);/, 'const S = {};'));
  const rejected = runLint(f.root, ['--report']);
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.match(rejected.stderr, /unproved split copy namespace/);
  // An independent local root in a non-copy comparison is not a forwarded-copy rewrite.
  const comparison = splitCopyFixture();
  fs.appendFileSync(path.join(comparison.root, comparison.part), '\nfunction compare(REPO_ROOT) { return S.REPO_ROOT === REPO_ROOT; }\n');
  const compared = runLint(comparison.root, ['--report']);
  assert.equal(compared.status, 0, compared.stderr);
  assert.match(compared.stdout, /2 finding\(s\) in 1 file\(s\)/);
  const foreign = makeRepo({
    'tests/foreign.test.js': 'const S = { REPO_ROOT: 1 }; fs.cpSync(S.REPO_ROOT, dst);\n',
    'tests/positive.test.js': 'fs.cpSync(REPO_ROOT, dst);\n',
  });
  const ordinary = runLint(foreign, ['--report']);
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.match(ordinary.stdout, /tests\/positive\.test\.js:1/);
  assert.doesNotMatch(ordinary.stdout, /tests\/foreign/);
  assert.match(ordinary.stdout, /1 finding\(s\) in 1 file\(s\)/);
});

test('valid browser v2 metadata preserves unrelated copy findings and stale provenance refuses', () => {
  for (const mutation of ['none', 'record', 'plan', 'extra']) {
    const root = makeRepo({ ...dirFiles('bin', 101), 'tests/a.test.js': A_TEST });
    const owner = browserSplitFixture(root, { entry: 'public/js/owner.js', source: '(function () { window.Owner = {}; })();\n' });
    if (mutation === 'record') fs.unlinkSync(path.join(root, owner.manifest.logical.recordPath));
    if (mutation === 'plan') owner.manifest.planSha256 = '0'.repeat(64);
    if (mutation === 'extra') owner.manifest.files.push('public/js/unclaimed.js');
    if (['plan', 'extra'].includes(mutation)) fs.writeFileSync(path.join(root, owner.manifestPath), JSON.stringify(owner.manifest));
    git(root, ['add', '-A']);
    const result = runLint(root, ['--report']);
    assert.equal(result.status, mutation === 'none' ? 0 : 1, mutation + result.stdout + result.stderr);
    if (mutation === 'none') {
      assert.match(result.stdout, /tests\/a\.test\.js:/);
      assert.match(result.stdout, /2 finding\(s\) in 1 file\(s\)/);
    }
  }
});
