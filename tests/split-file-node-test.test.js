'use strict';

// The node-test kind cuts a node:test file at top-level test-registering
// statements into `<base>.NN.test.js` siblings, duplicating only the preamble each fragment references.
//
// Every case runs in a temp git repository and drives the CLI by spawn: the fixture is copied to
// `tests/<name>.test.js`, committed and split there, so nothing in the worktree is touched and `verify`
// can read the PARENT revision of the entry.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const { countLines } = require('../tools/split-file/rewrite-ops.js');
const { binScript } = require('../packages/shared/repo-root');

const ROOT = path.resolve(__dirname, '..');
// The CLI is spawned from this tree's own entry-script directory ('bin' here, 'tools' in the export).
const BIN = binScript('split-file.js', __dirname);
const FIXTURES = path.join(ROOT, 'tests', 'fixtures', 'split-file', 'node-test');

// Callers register `t.after(() => fs.rmSync(dir, { recursive: true, force: true }))` (or wrap the body
// in try/finally): the host TMPDIR has no sweep, so an unregistered repo is a permanent leftover.
function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-node-test-'));
  execFileSync('git', ['init', '-q', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'split-file@example.test'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'split-file test'], { cwd: dir });
  return dir;
}

function commitFixture(dir, name) {
  const rel = `tests/${name}.test.js`;
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, `${name}.fixture.js`), path.join(dir, rel));
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', `fixture ${name}`], { cwd: dir });
  return rel;
}

// The same as commitFixture, for a fixture whose text lives in this file rather than in
// tests/fixtures/split-file/node-test/: a refusal case must pin the SHAPE, never another lane's file.
function commitInlineFixture(dir, name, text) {
  const rel = `tests/${name}.test.js`;
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', `fixture ${name}`], { cwd: dir });
  return rel;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

function planOf(dir, rel = 'plan.json') {
  return JSON.parse(read(dir, rel));
}

function runNodeTest(dir, rel) {
 // A nested runner must not inherit the parent's child-v8 role: Node otherwise exits 0
 // after warning that recursive run() was skipped, without executing the fixture.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test', '--test-reporter=tap', rel], { cwd: dir, encoding: 'utf8', env });
}

const PLAIN_HEADER = [
  '// @test-inputs: ./loop.fixture.js',
  '// Fixture: requires, consts, three helpers and twelve tests.',
  '// The two comment lines above are the HEADER: they must be copied verbatim to every fragment.',
].join('\n');

const LOOP_TEXT = [
  'for (const item of CASES) {',
  '  test(`case ${item}`, () => {',
  "    assert.equal(typeof item, 'string');",
  '  });',
  '}',
].join('\n');

const WRAPPER_TEXT = [
  "rawSourceTest('wrapper', () => {",
  '  assert.ok(true);',
  '});',
].join('\n');

test('a plain node:test file cuts into ordered fragments that run, hold only their preamble, and verify', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = commitFixture(dir, 'plain');
  const target = 60;

  const planned = run(['plan', entry, '--out', 'plan.json', '--target', String(target)], dir);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /^plan: tests\/plain\.test\.js fragments=\d+ maxFragmentLines=\d+ titles=12$/m);
  const plan = planOf(dir);
  assert.equal(plan.kind, 'node-test');
  assert.equal(plan.target, target);
  assert.equal(plan.titles.count, 12);
  assert.ok(plan.fragments.length >= 3, `expected >= 3 fragments, got ${plan.fragments.length}`);
  assert.deepEqual(
    plan.fragments.map((fragment) => fragment.path),
    plan.fragments.map((fragment, index) => `tests/plain.${String(index + 1).padStart(2, '0')}.test.js`),
  );

  const applied = run(['apply', '--plan', 'plan.json'], dir);
  assert.equal(applied.status, 0, applied.stderr);
 // The entry is deleted by apply; only the fragments remain in tests/.
  assert.equal(fs.existsSync(path.join(dir, entry)), false, 'the entry file must be deleted');
  assert.deepEqual(
    fs.readdirSync(path.join(dir, 'tests')).sort(),
    plan.fragments.map((fragment) => path.basename(fragment.path)).sort(),
  );

  for (const fragment of plan.fragments) {
    const text = read(dir, fragment.path);
    assert.ok(countLines(text) <= target, `${fragment.path} is ${countLines(text)} lines, over target ${target}`);
    const result = runNodeTest(dir, fragment.path);
    assert.equal(result.status, 0, `${fragment.path}\n${result.stdout}\n${result.stderr}`);
  }

 // The manifest lists the fragments explicitly and records the deleted entry.
  const manifest = JSON.parse(read(dir, 'lint/split-manifests/tests-plain.test.js.json'));
  assert.equal(manifest.kind, 'node-test');
  assert.deepEqual(manifest.fragments, plan.fragments.map((fragment) => fragment.path));
  assert.deepEqual(manifest.files, manifest.fragments);
  assert.deepEqual(manifest.deleted, [entry]);
  assert.deepEqual(manifest.splices, []);

 // A helper one test uses travels with that test only.
  const withHelper = plan.fragments.filter((fragment) => read(dir, fragment.path).includes('function onlyHere('));
  assert.equal(withHelper.length, 1, 'onlyHere must be duplicated into exactly the fragment that calls it');
  for (const fragment of plan.fragments) {
    if (withHelper[0].path === fragment.path) continue;
    assert.ok(!read(dir, fragment.path).includes('onlyHere'), `${fragment.path} carries an unreferenced helper`);
  }

  const verified = run(['verify', '--plan', 'plan.json', '--tree', '.'], dir);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.match(verified.stdout, /^verify: tests\/plain\.test\.js DELETED OK$/m);
  assert.match(verified.stdout, /multiset OK/);
  for (const fragment of plan.fragments) assert.match(verified.stdout, new RegExp(`^verify: ${fragment.path.replace(/\./g, '\\.')} OK$`, 'm'));
});

test('the header (the // @test-inputs: line and the leading comment) opens every fragment verbatim', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = commitFixture(dir, 'plain');
  assert.equal(run(['plan', entry, '--out', 'plan.json', '--target', '60'], dir).status, 0);
  const plan = planOf(dir);
  const original = read(dir, entry);
  assert.equal(run(['apply', '--plan', 'plan.json'], dir).status, 0);
  for (const fragment of plan.fragments) {
    const text = read(dir, fragment.path);
    assert.ok(text.startsWith(`${PLAIN_HEADER}\n`), `${fragment.path} does not open with the header:\n${text.slice(0, 200)}`);
    assert.ok(text.includes("'use strict';"), `${fragment.path} lost the directive`);
  }
 // plan.header is the original's own line span: the three comment lines, closing on the blank line 4.
  const source = original.split('\n');
  assert.deepEqual(plan.header, [1, 4]);
  assert.equal(source.slice(plan.header[0] - 1, plan.header[1] - 1).join('\n'), PLAIN_HEADER);
});

// Isolation: the node-test kind is a pure textual cut -- a fragment is the entry's own bytes plus the
// preamble it references, so the emitter adds NO generated provenance header, and a fragment can never
// name a design doc the export does not carry (the cjs/browser kinds' `// Design:` header is generated
// there and only there).
test('a fragment carries no generated header, so no fragment cites a design doc by path', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = commitFixture(dir, 'plain');
  assert.equal(run(['plan', entry, '--out', 'plan.json', '--target', '60'], dir).status, 0);
  const plan = planOf(dir);
  assert.equal(run(['apply', '--plan', 'plan.json'], dir).status, 0);
  for (const fragment of plan.fragments) {
    const text = read(dir, fragment.path);
    assert.doesNotMatch(text, /^\/\/ Design: .*docs\//m, `${fragment.path} names a design doc`);
    assert.ok(!text.includes('Generated by tools/split-file.js'), `${fragment.path} is not emitter-generated text`);
  }
});

test('a test-registering loop and a wrapper call are single units, never split internally', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = commitFixture(dir, 'loop');
  const planned = run(['plan', entry, '--out', 'plan.json', '--target', '8'], dir);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = planOf(dir);
 // Exactly three cut units: the for-loop, the rawSourceTest(...) call, the tail test.
  assert.equal(plan.fragments.reduce((total, fragment) => total + fragment.units.length, 0), 3);
  assert.equal(plan.fragments.reduce((total, fragment) => total + (fragment.nested ? 1 : 0), 0), 0);

  assert.equal(run(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir).status, 0);
  const texts = plan.fragments.map((fragment) => read(dir, path.join('tree', fragment.path)));
  assert.equal(texts.filter((text) => text.includes(LOOP_TEXT)).length, 1, 'the loop must appear whole in one fragment');
  assert.equal(texts.filter((text) => text.includes(WRAPPER_TEXT)).length, 1, 'the wrapper call must appear whole in one fragment');
  for (const text of texts) {
    const openings = text.split('for (const item of CASES) {').length - 1;
    assert.ok(openings <= 1);
    if (openings === 1) assert.ok(text.includes(LOOP_TEXT), 'the loop was cut internally');
  }

  const verified = run(['verify', '--plan', 'plan.json', '--tree', 'tree'], dir);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.match(verified.stdout, /multiset OK/);
 // The wrapper's own `test(title, fn)` body is reproduced verbatim in its fragment, so it is in the multiset.
  assert.match(verified.stdout, /titles: 3 original, 3 fragments/);
});

test('every refusal class exits 3 with one `refuse:` line naming file:line and code', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = commitFixture(dir, 'refusals');
  const planned = run(['plan', entry, '--out', 'plan.json'], dir);
  assert.equal(planned.status, 3, planned.stdout + planned.stderr);
  const lines = planned.stdout.split('\n').filter((line) => line.startsWith('refuse: '));
  assert.equal(lines.length, 5, planned.stdout);
  assert.match(lines.join('\n'), /^refuse: R-2 tests\/refusals\.test\.js:13 hook beforeEach$/m);
  assert.match(lines.join('\n'), /^refuse: R-2 tests\/refusals\.test\.js:17 shared-binding seq$/m);
  assert.match(lines.join('\n'), /^refuse: R-4 tests\/refusals\.test\.js:23 load-effect fs\.mkdtempSync$/m);
  assert.match(lines.join('\n'), /^refuse: R-4 tests\/refusals\.test\.js:24 load-effect process\.env\.SPLIT_FILE_FIXTURE$/m);
  assert.match(lines.join('\n'), /^refuse: R-4 tests\/refusals\.test\.js:29 load-effect writeIt$/m);
 // A refused plan is still written for diagnosis, but apply will not move it: it exits 3 (the
 // dispatcher maps the emitter's plan-refusals refusal), reports the refusal count and leaves the entry.
  const applied = run(['apply', '--plan', 'plan.json'], dir);
  assert.equal(applied.status, 3);
  assert.match(applied.stderr, /plan carries 5 refusal\(s\)/);
  assert.ok(fs.existsSync(path.join(dir, entry)), 'a refused apply must not delete the entry');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'tests')), ['refusals.test.js']);
});

test('an over-target describe gets a nested cut; a body-level hook is refused', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = commitFixture(dir, 'nested');
  const target = 30;
  const planned = run(['plan', entry, '--out', 'plan.json', '--target', String(target)], dir);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = planOf(dir);
  assert.ok(plan.fragments.length >= 2, `expected >= 2 fragments, got ${plan.fragments.length}`);
  for (const fragment of plan.fragments) {
    assert.ok(fragment.nested, `${fragment.path} should be a nested fragment`);
    assert.equal(fragment.nested.titleLiteral, "'t'");
    assert.deepEqual(fragment.nested.wrapper, [9, 81]);
    assert.ok(fragment.nested.units.length >= 1, 'a nested fragment carries at least one body test');
    assert.deepEqual(fragment.nested.bodyPreamble, [[10, 10]], 'the body-level const double is duplicated');
    assert.deepEqual(fragment.units, []);
  }
  assert.equal(plan.fragments.reduce((total, fragment) => total + fragment.nested.units.length, 0), 10);
  assert.equal(run(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir).status, 0);
  for (const fragment of plan.fragments) {
    const text = read(dir, path.join('tree', fragment.path));
    const wrapper = text.indexOf("describe('t', () => {");
    assert.ok(wrapper >= 0, `${fragment.path} has no describe wrapper:\n${text}`);
    assert.ok(text.indexOf("test('", wrapper) > wrapper, `${fragment.path} wraps no test call`);
    assert.ok(countLines(text) <= target, `${fragment.path} is ${countLines(text)} lines, over target ${target}`);
    const result = runNodeTest(path.join(dir, 'tree'), fragment.path);
    assert.equal(result.status, 0, `${fragment.path}\n${result.stdout}\n${result.stderr}`);
  }
  const verified = run(['verify', '--plan', 'plan.json', '--tree', 'tree'], dir);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.match(verified.stdout, /multiset OK/);
  assert.match(verified.stdout, /\(\+\d+ re-wrapped describe title/);

 // The same describe with a beforeEach inside its body cannot be cut cleanly: refuse it.
  const hookDir = tmpRepo();
  t.after(() => fs.rmSync(hookDir, { recursive: true, force: true }));
  const hookEntry = commitFixture(hookDir, 'nested-hook');
  const refused = run(['plan', hookEntry, '--out', 'plan.json', '--target', '20'], hookDir);
  assert.equal(refused.status, 3, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^refuse: R-2 tests\/nested-hook\.test\.js:\d+ hook beforeEach$/m);
});

test('verify catches a tampered byte, a dropped test title, and an entry left in place', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = commitFixture(dir, 'plain');
  assert.equal(run(['plan', entry, '--out', 'plan.json', '--target', '60'], dir).status, 0);
  const plan = planOf(dir);
  assert.equal(run(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir).status, 0);
  const pristine = new Map(plan.fragments.map((fragment) => [fragment.path, read(dir, path.join('tree', fragment.path))]));
  const revert = () => {
    for (const [rel, text] of pristine) fs.writeFileSync(path.join(dir, 'tree', rel), text);
    fs.rmSync(path.join(dir, 'tree', entry), { force: true });
  };

 // (a) one changed byte inside a moved test
  const first = plan.fragments[0].path;
  fs.writeFileSync(path.join(dir, 'tree', first), pristine.get(first).replace('add(1, 1)', 'add(1, 2)'));
  const tampered = run(['verify', '--plan', 'plan.json', '--tree', 'tree'], dir);
  assert.equal(tampered.status, 1, tampered.stdout);
  assert.match(tampered.stdout, new RegExp(`^verify: ${first.replace(/\./g, '\\.')} DIFF \\d+$`, 'm'));
  revert();

 // (b) one test() call removed from a fragment -> the title multiset loses it
  const text = pristine.get(first);
  const start = text.indexOf("test('adds one to one'");
  const end = text.indexOf('\n});', start);
  assert.ok(start >= 0 && end > start, 'the fixture fragment shape changed');
  fs.writeFileSync(path.join(dir, 'tree', first), text.slice(0, start) + text.slice(end + '\n});'.length));
  const dropped = run(['verify', '--plan', 'plan.json', '--tree', 'tree'], dir);
  assert.equal(dropped.status, 1, dropped.stdout);
  assert.match(dropped.stdout, /multiset DIFF -missing adds one to one/);
  revert();

 // (c) the entry left in place is not a split
  fs.copyFileSync(path.join(FIXTURES, 'plain.fixture.js'), path.join(dir, 'tree', entry));
  const stillThere = run(['verify', '--plan', 'plan.json', '--tree', 'tree'], dir);
  assert.equal(stillThere.status, 1, stillThere.stdout);
  assert.match(stillThere.stdout, /^verify: tests\/plain\.test\.js STILL-PRESENT$/m);
  revert();

 // and the reverted tree verifies clean
  const clean = run(['verify', '--plan', 'plan.json', '--tree', 'tree'], dir);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
});

// Refusal half: the minimal shape that made a real file refuse (line 109)
// — a module-level `let` written from inside a function. Cloning it into fragments would give each fragment
// its own copy and silently restart the counter, so the shared-binding rule refuses the file. Held as text here
// rather than pointed at that real path: a real file's contents belong to its own lane and change under us.
const SHARED_BINDING_FIXTURE = [
  "'use strict';",
  '',
  "const { test } = require('node:test');",
  "const assert = require('node:assert/strict');",
  '',
  'let _ctxSeq = 0;',
  'function nextGeneration() {',
  '  _ctxSeq += 1;',
  '  return _ctxSeq;',
  '}',
  '',
  "test('a generation increments', () => {",
  '  assert.equal(nextGeneration(), 1);',
  '  assert.equal(nextGeneration(), 2);',
  '});',
  '',
].join('\n');

test('the real-file smoke matches the census (an unfrozen real test is accepted; a fixture is refused)', (t) => {
 // Real files only, and only an unfrozen one: prompt-submission-surfaces is a small node:test file the
 // burn-down never splits, so its acceptance is stable. A file the burn-down splits must never be pinned.
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-node-test-out-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const accepted = run(['plan', 'packages/ctm/tests/prompt-submission-surfaces.test.js', '--out', path.join(out, 'pss.json')], ROOT);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.match(accepted.stdout, /^plan: packages\/ctm\/tests\/prompt-submission-surfaces\.test\.js fragments=\d+ maxFragmentLines=\d+ titles=\d+$/m);
  const plan = JSON.parse(fs.readFileSync(path.join(out, 'pss.json'), 'utf8'));
  assert.equal(plan.kind, 'node-test');
  assert.ok(plan.fragments.length >= 1);
  assert.deepEqual(plan.refusals, []);
  assert.ok(plan.fragments.every((fragment) => fragment.path.startsWith('packages/ctm/tests/prompt-submission-surfaces.')));

 // The refusal half runs on a fixture built here, so no other lane's file contents are pinned.
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rel = commitInlineFixture(dir, 'shared-binding', SHARED_BINDING_FIXTURE);
  const refused = run(['plan', rel, '--out', 'plan.json'], dir);
  assert.equal(refused.status, 3, refused.stdout + refused.stderr);
  const bindingLine = SHARED_BINDING_FIXTURE.split('\n').findIndex((line) => line.startsWith('let _ctxSeq')) + 1;
  assert.match(refused.stdout, new RegExp(`^refuse: R-2 tests/shared-binding\\.test\\.js:${bindingLine} shared-binding _ctxSeq$`, 'm'));
  assert.deepEqual(planOf(dir).refusals.map((refusal) => refusal.detail), ['shared-binding _ctxSeq']);
});

// A test file once split into fragments that got `FakeHistoryTerminal` without its
// `.prototype.open`, breaking every test, because a property assignment and a
// bare `require(x);` declare no name the reference closure could select.
test('a prototype completion travels with its binding and a bare require reaches every fragment', (t) => {
  const dir = tmpRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'attach-side-effect.js'), "globalThis.__attachSideEffect = 'installed';\n");
  const rel = commitFixture(dir, 'attach');
  const planned = run(['plan', rel, '--target', 18, '--out', 'plan.json'].map(String), dir);
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  const plan = planOf(dir);
  assert.ok(plan.fragments.length >= 2, `expected a cut, got ${plan.fragments.length} fragment(s)`);
  const applied = run(['apply', '--plan', 'plan.json'], dir);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  for (const fragment of plan.fragments) {
    const text = read(dir, fragment.path);
    assert.match(text, /^require\('\.\/attach-side-effect\.js'\);$/m, `${fragment.path} keeps the bare require`);
    if (/new Fake\(\)/.test(text)) {
      assert.match(text, /^Fake\.prototype\.open = /m, `${fragment.path} uses Fake and must carry its prototype`);
      assert.match(text, /^Fake\.prototype\.grow = /m, `${fragment.path} uses Fake and must carry its prototype`);
    }
    const result = runNodeTest(dir, fragment.path);
    assert.equal(result.status, 0, `${fragment.path}\n${result.stdout}${result.stderr}`);
  }
  const verified = run(['verify', '--plan', 'plan.json', '--tree', '.'], dir);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
});


test('shared-entry layout preserves one fixture, registration order, and one cleanup hook', () => {
  const dir = tmpRepo();
  try {
    const entry = commitInlineFixture(dir, 'shared-owner', [
      "'use strict';",
      "const { test, after } = require('node:test');",
      "const assert = require('node:assert/strict');",
      'const seen = new Set();',
      "const stamp = new Date('2026-01-01T00:00:00.000Z').toISOString();",
      "after(() => { assert.deepEqual([...seen], ['first', 'second']); process.stdout.write('SHARED_CLEANUP_ONCE\\n'); });",
      "test('first owns the initial fixture', () => {",
      '  assert.equal(seen.size, 0);',
      "  assert.equal(stamp, '2026-01-01T00:00:00.000Z');",
      "  seen.add('first');",
      '});',
      "test('second sees the same fixture', () => {",
      "  assert.deepEqual([...seen], ['first']);",
      "  seen.add('second');",
      '});',
      '',
    ].join('\n'));
    const original = runNodeTest(dir, entry);
    assert.equal(original.status, 0, original.stdout + original.stderr);
    assert.equal((original.stdout.match(/SHARED_CLEANUP_ONCE/g) || []).length, 1);
    const planned = run(['plan', entry, '--layout', 'shared-entry', '--target', '12', '--out', 'plan.json'], dir);
    assert.equal(planned.status, 0, planned.stdout + planned.stderr);
    const plan = planOf(dir);
    assert.equal(plan.kind, 'node-test-shared');
    assert.deepEqual(plan.refusals, []);
    const applied = run(['apply', '--plan', 'plan.json'], dir);
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    assert.equal(fs.existsSync(path.join(dir, entry)), true);
    const discoverable = fs.readdirSync(path.join(dir, 'tests')).filter(name => name.endsWith('.test.js'));
    assert.deepEqual(discoverable, [path.basename(entry)], 'the original entry is the only runner');
    const result = runNodeTest(dir, entry);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal((result.stdout.match(/SHARED_CLEANUP_ONCE/g) || []).length, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /# tests 2/);
    const verified = run(['verify', '--plan', 'plan.json', '--tree', '.'], dir);
    assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const HINT_PREFIX = 'hint: ';
const REPLAN_PREFIX = 'replan: ';

function linesWith(text, prefix) {
  return text.split('\n').filter((line) => line.startsWith(prefix));
}

function shellRoundTrip(command, cwd) {
  const res = spawnSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\0' "$@"`], {
    cwd,
    encoding: 'utf8',
  });
  assert.strictEqual(res.status, 0, res.stderr);
  const words = res.stdout.split('\0');
  words.pop();
  return words;
}

test('hint: multiple refusals give exactly one hint and one replan, still exit 3', () => {
  const dir = tmpRepo();
  try {
    const entry = commitFixture(dir, 'refusals');
    const before = read(dir, entry);
    const res = run(['plan', entry, '--out', 'plan.json'], dir);
    assert.strictEqual(res.status, 3, `${res.stdout}${res.stderr}`);
    assert.strictEqual(linesWith(res.stdout, 'refuse: ').length, 5);
    assert.strictEqual(linesWith(res.stdout, HINT_PREFIX).length, 1);
    assert.strictEqual(linesWith(res.stdout, REPLAN_PREFIX).length, 1);
    assert.strictEqual(read(dir, entry), before);
    assert.strictEqual(planOf(dir, 'plan.json').kind, 'node-test');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replan hint quotes hostile arguments literally and executes nothing', () => {
  const dir = tmpRepo();
  try {
    const sentinel = path.join(dir, 'SENTINEL');
    const name = "hostile'name $(touch SENTINEL) `touch SENTINEL` space";
    const entry = commitInlineFixture(dir, name, SHARED_BINDING_FIXTURE);
    const originalArgs = [
      entry,
      '--kind', 'node-test',
      '--target', '1000',
      '--cap', '1500',
      '--out', "plan'$(touch SENTINEL)`x`.json",
    ];
    const res = run(['plan', ...originalArgs], dir);
    assert.strictEqual(res.status, 3, `${res.stdout}${res.stderr}`);
    const replans = linesWith(res.stdout, REPLAN_PREFIX);
    assert.strictEqual(replans.length, 1);
    const command = replans[0].slice(REPLAN_PREFIX.length);
    assert.deepStrictEqual(
      shellRoundTrip(command, dir),
      ['node', 'tools/split-file.js', 'plan', ...originalArgs, '--layout', 'shared-entry'],
    );
    assert.strictEqual(fs.existsSync(sentinel), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hint: R-4-only inline mkdtemp fixture prints no hint and stays exit 3', () => {
  const dir = tmpRepo();
  try {
    const src = [
      "const fs = require('node:fs');",
      "const os = require('node:os');",
      "const path = require('node:path');",
      "const { test } = require('node:test');",
      "const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'inline-'));",
      "test('uses scratch', () => { if (!scratch) throw new Error('no scratch'); });",
      '',
    ].join('\n');
    const entry = commitInlineFixture(dir, 'inline-scratch', src);
    const res = run(['plan', entry, '--out', 'plan.json'], dir);
    assert.strictEqual(res.status, 3, `${res.stdout}${res.stderr}`);
    const refusals = linesWith(res.stdout, 'refuse: ');
    assert.ok(refusals.length > 0, res.stdout);
    assert.ok(
      refusals.every((line) => line.startsWith('refuse: R-4 ')),
      refusals.join('\n'),
    );
    assert.strictEqual(linesWith(res.stdout, HINT_PREFIX).length, 0);
    assert.strictEqual(linesWith(res.stdout, REPLAN_PREFIX).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hint: explicit --layout shared-entry is accepted and prints no hint', () => {
  const dir = tmpRepo();
  try {
    const entry = commitInlineFixture(dir, 'shared-entry-ok', SHARED_BINDING_FIXTURE);
    const res = run([
      'plan', entry,
      '--kind', 'node-test', '--target', '1000', '--cap', '1500',
      '--layout', 'shared-entry', '--out', 'plan.json',
    ], dir);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.strictEqual(linesWith(res.stdout, HINT_PREFIX).length, 0);
    assert.strictEqual(linesWith(res.stdout, REPLAN_PREFIX).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The node-test kind's two refusals: a top-level statement the copier has no
// plain-declaration branch for -- a guard `if (…) throw`, a `try { … } finally { … }` that installs and
// restores a module override -- used to be refused BY SHAPE, and a `require('mod').fn(…)` initializer, a
// `require.resolve(…)` and the `Object` statics beside them were refused as unrecognised members. Every
// one of them is now either load-safe by the rules above or carried by EVERY fragment (`always`, like a
// bare `require(x);`), so no fragment can silently lose a load-time effect.
const S1_GUARD_FIXTURE = [
  "'use strict';",
  "const { test } = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const path = require('node:path');",
  "const pathModule = require('node:path');",
  "const BASENAME = require('node:path').basename('/tmp/a/b.js');",
  "const SELF_IS_CACHED = require.resolve('node:path').length > 0;",
  "const BASENAME_DESCRIPTOR = Object.getOwnPropertyDescriptor(pathModule, 'basename');",
  "const CACHE_HAS_SELF = Object.prototype.hasOwnProperty.call(require.cache, __filename);",
  'let guarded;',
  'try {',
  "  Object.defineProperty(pathModule, 'basename', BASENAME_DESCRIPTOR);",
  "  if (typeof BASENAME_DESCRIPTOR.value !== 'function' || !CACHE_HAS_SELF) throw new Error('the load-time guard did not hold');",
  "  guarded = pathModule.basename('/x/y.js');",
  '} finally {',
  "  Object.defineProperty(pathModule, 'basename', BASENAME_DESCRIPTOR);",
  '}',
  '',
  "test('guard one', () => {",
  "  assert.equal(path.basename('/tmp/a/b.js'), 'b.js');",
  "  assert.equal(guarded, 'y.js');",
  '  assert.ok(SELF_IS_CACHED);',
  '});',
  '',
  "test('guard two', () => {",
  "  assert.equal(BASENAME, 'b.js');",
  '  assert.ok(CACHE_HAS_SELF);',
  '});',
  '',
].join('\n');

test('a top-level guard/try-finally and require-chained initializers plan, carry into every fragment, and run', (t) => {
  const dir = tmpRepo();
  try {
    const entry = commitInlineFixture(dir, 's1-guard', S1_GUARD_FIXTURE);
    const planned = run(['plan', entry, '--out', 'plan.json', '--target', '20'], dir);
    assert.equal(planned.status, 0, planned.stdout + planned.stderr);
    assert.equal(linesWith(planned.stdout, 'refuse: ').length, 0, planned.stdout);
    const plan = planOf(dir);
    assert.equal(plan.fragments.length, 2, planned.stdout);
 // The by-shape statement is a preamble entry of its own (it declares no name), and it is carried by
 // EVERY fragment, which is what keeps a load-time guard from disappearing with the fragment that
 // happened to reference nothing it binds.
    const carried = plan.preamble.filter((entryRow) => entryRow.names.length === 0);
    assert.equal(carried.length, 1, JSON.stringify(plan.preamble));
    assert.deepEqual(carried[0].range, [11, 17], 'the try/finally block is the carried entry');
    for (const fragment of plan.fragments) {
      assert.ok(fragment.preamble.includes(carried[0].id), `${fragment.path} preamble: ${JSON.stringify(fragment.preamble)}`);
    }

    assert.equal(run(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir).status, 0);
    for (const fragment of plan.fragments) {
      const text = read(dir, path.join('tree', fragment.path));
      for (const carried of ['let guarded;', 'try {', '} finally {', 'the load-time guard did not hold', 'BASENAME_DESCRIPTOR']) {
        assert.ok(text.includes(carried), `${fragment.path} lost the carried statement: ${carried}\n${text}`);
      }
    }

    const verified = run(['verify', '--plan', 'plan.json', '--tree', 'tree'], dir);
    assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    assert.match(verified.stdout, /multiset OK/);
    assert.match(verified.stdout, /titles: 2 original, 2 fragments/);

    assert.equal(run(['apply', '--plan', 'plan.json'], dir).status, 0);
    for (const fragment of plan.fragments) {
      const result = runNodeTest(dir, fragment.path);
      assert.equal(result.status, 0, `${fragment.path}\n${result.stdout}\n${result.stderr}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unrecognised top-level statement and a load-time env write still refuse', (t) => {
  const dir = tmpRepo();
  try {
    const src = [
      "'use strict';",
      "const { test } = require('node:test');",
      "const fs = require('node:fs');",
      "process.env.SPLIT_FILE_S1_FIXTURE = '1';",
      'while (true) break;',
      "test('still here', () => {});",
      '',
    ].join('\n');
    const entry = commitInlineFixture(dir, 's1-still-refused', src);
    const res = run(['plan', entry, '--out', 'plan.json'], dir);
    assert.strictEqual(res.status, 3, `${res.stdout}${res.stderr}`);
    const refusals = linesWith(res.stdout, 'refuse: ');
    assert.ok(
      refusals.some((line) => line === `refuse: R-4 ${entry}:4 load-effect process.env.SPLIT_FILE_S1_FIXTURE`),
      refusals.join('\n'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The count-baseline cohort a node-test split implies. Its files are emitted as
// SIBLINGS of the entry (`<base>.NN.test.js`) and the entry is DELETED, so the `<dir>/parts`+`<dir>/init`
// spelling every directory-layout kind uses names nothing that exists: the cohort's ceiling has to
// follow the code into the emitted fragment FILES, each spelled relative to the lint's own project
// exactly like the entry. Before this fix `apply --ledgers` recorded
// `tests/test-process-launcher.test.js=tests/parts,tests/init`, so no fragment inherited the cohort's
// rows and the layout-literal ratchet refused the commit with a literal-layout-spelling error.
function s3Plan(ctm, suffix = '') {
  return {
    kind: 'node-test',
    entry: `${ctm}/tests/example${suffix}.test.js`,
    fragments: [
      { path: `${ctm}/tests/example${suffix}.01.test.js` },
      { path: `${ctm}/tests/example${suffix}.02.test.js` },
    ],
  };
}

// The context `apply --ledgers` builds, with the lints' own runner replaced by a recorder: the argv a
// split commit would spawn is what these tests read, and no lint process is started.
function s3Context(plan) {
  return {
    root: ROOT,
    writeRoot: ROOT,
    entry: plan.entry,
    layoutDir: path.posix.dirname(plan.entry),
    plan,
    files: plan.fragments.map((fragment) => fragment.path),
    edits: [],
    manual: [],
    failures: [],
    readJson: () => null,
    run: () => { throw new Error('s3Specs installs the recording runner'); },
  };
}

// The cohort destinations a node-test split of `plan` must record, in both coordinate spaces this tree
// carries adapters for: CTM (the project chain) and '' (the repository root, which layout-literal-lint
// scans). The source and its fragments are relativized the same way, exactly like the entry.
function s3Expected(ctm, plan) {
  const rel = (value) => value.slice(`${ctm}/`.length);
  return [
    `${rel(plan.entry)}=${plan.fragments.map((fragment) => rel(fragment.path)).join(',')}`,
    `${plan.entry}=${plan.fragments.map((fragment) => fragment.path).join(',')}`,
  ];
}

function s3Specs(context, adapterFilter) {
  const { applyCountBaselines, COUNT_BASELINE_LINTS } = require('../tools/split-file/ledgers-count.js');
  const calls = [];
  context.countBaselineLints = COUNT_BASELINE_LINTS.filter(adapterFilter);
  context.run = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: '', stderr: '' };
  };
  applyCountBaselines(context);
  assert.deepEqual(context.failures, []);
  return calls.map((call) => ({
    flag: call.args[call.args.length - 2],
    value: call.args[call.args.length - 1],
    root: call.options.cwd === ROOT,
  }));
}

test('a node-test plan relocates the count cohort onto its emitted sibling fragments', () => {
  const { relocationSpecFor } = require('../tools/split-file/ledgers-count.js');
  const ctm = require('../tools/lib-repo-layout').projectDirs(ROOT).ctm;
  const plan = s3Plan(ctm);
  const context = { entry: plan.entry, layoutDir: path.posix.dirname(plan.entry), plan };
  const [ctmSpec, rootSpec] = s3Expected(ctm, plan);
  assert.equal(relocationSpecFor(context, ctm), ctmSpec);
  assert.equal(relocationSpecFor(context, ''), rootSpec);
 // Every directory-layout kind, and a context that names no plan at all, keeps the historical bytes.
  const cjs = { kind: 'cjs', entry: `${ctm}/lib/example.js`, layout: { dir: `${ctm}/lib/example` } };
  assert.equal(
    relocationSpecFor({ entry: cjs.entry, layoutDir: cjs.layout.dir, plan: cjs }, ctm),
    'lib/example.js=lib/example/parts,lib/example/init',
  );
  assert.equal(
    relocationSpecFor({ entry: `${ctm}/lib/example.js`, layoutDir: `${ctm}/lib/example` }, ctm),
    'lib/example.js=lib/example/parts,lib/example/init',
  );
});

test('the count-baseline pass hands every adapter the emitted fragment list', () => {
  const ctm = require('../tools/lib-repo-layout').projectDirs(ROOT).ctm;
  const plan = s3Plan(ctm);
  const [ctmSpec, rootSpec] = s3Expected(ctm, plan);
  const calls = s3Specs(s3Context(plan), () => true);
  assert.ok(calls.length >= 2, 'the CTM chain and the root tree each carry count adapters');
  for (const call of calls) {
    assert.equal(call.flag, '--relocate-baseline', call.value);
    assert.equal(call.value, call.root ? rootSpec : ctmSpec);
  }
 // Both coordinate spaces are really covered, not just declared.
  assert.ok(calls.some((call) => call.value === ctmSpec), JSON.stringify(calls));
  assert.ok(calls.some((call) => call.value === rootSpec), JSON.stringify(calls));
});

test('the atomic batch form spells every plan\'s cohort in the same coordinate space', () => {
  const ctm = require('../tools/lib-repo-layout').projectDirs(ROOT).ctm;
  const first = s3Plan(ctm);
  const second = s3Plan(ctm, '-two');
  const context = s3Context(first);
  context.batchPlans = [first, second];
  const calls = s3Specs(context, (adapter) => adapter.batchRelocation);
  assert.ok(calls.length >= 1, 'at least the CTM silent-catch adapter batches');
  for (const call of calls) {
    assert.equal(call.flag, '--relocate-baselines', call.value);
    assert.deepEqual(JSON.parse(call.value), [
      s3Expected(ctm, first)[call.root ? 1 : 0],
      s3Expected(ctm, second)[call.root ? 1 : 0],
    ]);
  }
});
