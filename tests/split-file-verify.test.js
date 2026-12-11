'use strict';
// @test-inputs: ../tools/split-file/browser-delivery.js ../tools/logical-browser-source.js

// verifyTree re-derives the emitted tree from the plan and the ORIGINAL bytes and compares byte-for-byte,
// then proves every moved declaration with the move-only AST normaliser. It is what lets tools/split-file.js
// admit a split commit instead of asking a reviewer to read a 900-line move by eye.
//
// Every case runs in a temp directory; nothing is written into the worktree.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const { emitCjs, runApply } = require('../tools/split-file/emit-cjs');
const { verifyTree, runVerify, compareBytes } = require('../tools/split-file/verify');
const { normalizeAst, findDeclaration } = require('../tools/move-only-check');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const scaffold = require('./fixtures/split-file/roundtrip/run-fixture');

const REPO = path.resolve(__dirname, '..');
const FIXTURE_DIR = path.join(REPO, 'tests', 'fixtures', 'split-file', 'roundtrip');
const RUN_FIXTURE = path.join(FIXTURE_DIR, 'run-fixture.js');
const CAP = 1500;

function tempRoot(t, prefix = 'split-verify-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function treeFrom(files) {
  return (relative) => (files.has(relative) ? files.get(relative) : null);
}

function splitCycle(t, options = {}) {
  const source = fs.readFileSync(path.join(FIXTURE_DIR, 'cycle.js'), 'utf8');
  const root = tempRoot(t);
  const plan = scaffold.planFromSpec({
    source,
    entry: 'app/cycle.js',
    layoutDir: 'app/cycle',
    cap: CAP,
    parts: [
      { id: '01-even', alias: 'evenApi', names: ['even'] },
      { id: '02-odd', alias: 'oddApi', names: ['odd', 'run'] },
    ],
    state: { mutable: ['steps'] },
  });
  const model = scaffold.analyzeFixture(source);
  const planPath = options.planPath ?? 'lint/split-plans/cycle.json';
  const emitted = emitCjs({ source, model, plan, planPath });
  return { source, root, plan, model, planPath, ...emitted };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv() });
}

function captureStdout(run) {
  const original = process.stdout.write;
  const chunks = [];
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const result = run();
    return { result, output: chunks.join('') };
  } finally {
    process.stdout.write = original;
  }
}

test('verifyTree reports every emitted file OK on the tree apply produced', (t) => {
  const split = splitCycle(t);
  const result = verifyTree({
    plan: split.plan,
    originalSource: split.source,
    model: split.model,
    tree: treeFrom(split.files),
    planPath: split.planPath,
  });
  assert.equal(result.lines.filter((line) => !line.endsWith(' OK')).length, 0, result.lines.join('\n'));
  assert.equal(result.ok, true);
  assert.equal(result.lines.length, split.files.size + 3, 'one verify line per file plus one move-only line per moved fn');
  assert.ok(result.lines.includes('move-only: even OK'));
  assert.ok(result.lines.includes('move-only: odd OK'));
  assert.ok(result.lines.includes('move-only: run OK'));
});

test('one flipped byte in one part is exactly one DIFF at that byte offset', (t) => {
  const split = splitCycle(t);
  const partRel = 'app/cycle/parts/01-even.js';
  const text = split.files.get(partRel);
  const offset = 2;
  const flipped = new Map(split.files);
  flipped.set(partRel, `${text.slice(0, offset)}${text[offset] === 'x' ? 'y' : 'x'}${text.slice(offset + 1)}`);

  const result = verifyTree({
    plan: split.plan,
    originalSource: split.source,
    model: split.model,
    tree: treeFrom(flipped),
    planPath: split.planPath,
  });
  const diffs = result.lines.filter((line) => line.startsWith('verify:') && line.includes(' DIFF '));
  assert.equal(diffs.length, 1, result.lines.join('\n'));
  assert.equal(diffs[0], `verify: ${partRel} DIFF ${offset}`);
  assert.equal(result.ok, false);
});

test('a statement inserted into a moved function is a move-only DIFF', (t) => {
  const split = splitCycle(t);
  const partRel = 'app/cycle/parts/01-even.js';
  const text = split.files.get(partRel);
  const needle = 'function even(n) {';
  const index = text.indexOf(needle);
  assert.ok(index > 0, 'fixture shape changed');
  const injected = new Map(split.files);
  injected.set(partRel, `${text.slice(0, index + needle.length)}\n  void 0;${text.slice(index + needle.length)}`);

  const result = verifyTree({
    plan: split.plan,
    originalSource: split.source,
    model: split.model,
    tree: treeFrom(injected),
    planPath: split.planPath,
  });
  assert.equal(result.ok, false);
  const moveOnly = result.lines.filter((line) => line.startsWith('move-only: even'));
  assert.equal(moveOnly.length, 1, result.lines.join('\n'));
  assert.match(moveOnly[0], /^move-only: even DIFF at declaration\.body\.body$/);
});

test('a part missing from the tree is reported MISSING', (t) => {
  const split = splitCycle(t);
  const tree = (relative) => (relative === 'app/cycle/parts/01-even.js' ? null : split.files.get(relative));
  const result = verifyTree({
    plan: split.plan, originalSource: split.source, model: split.model, tree, planPath: split.planPath,
  });
  assert.equal(result.ok, false);
  assert.ok(result.lines.includes('verify: app/cycle/parts/01-even.js MISSING'), result.lines.join('\n'));
});

// --- a bigint literal's `value` is a NATIVE bigint, which JSON.stringify refuses outright -------------
//
// The move-only comparison is JSON on both sides, and before the stand-in in tools/move-only-check.js every
// plan for a file whose moved declaration holds a `123n` literal died with `TypeError: Do not know how to
// serialize a BigInt` instead of printing OK/DIFF (seven real plans did, e.g. packages/agent/lib/mcp-integration.js
// and tools/release-baseline.js). These three cases pin the mapping: it must keep the exact value (including
// above Number.MAX_SAFE_INTEGER and the negative unary form), stay JSON-serialisable, and never mutate the
// caller's AST.
const BIGINT_SOURCE = [
  "'use strict';",
  '',
  'function maskOf(value) {',
  '  return value & 0xffffffffffffffffn;',
  '}',
  '',
  'function scale(step) {',
  '  return step * 9007199254740993n;',
  '}',
  '',
  'function bounds() {',
  '  const zero = 0n;',
  '  const negative = -1n;',
  '  return { zero, negative, huge: 123456789012345678901234567890n };',
  '}',
  '',
  'module.exports = { maskOf, scale, bounds };',
  '',
].join('\n');

function splitBigints() {
  const plan = scaffold.planFromSpec({
    source: BIGINT_SOURCE,
    entry: 'app/bigint.js',
    layoutDir: 'app/bigint',
    cap: CAP,
    parts: [
      { id: '01-mask', alias: 'maskApi', names: ['maskOf'] },
      { id: '02-scale', alias: 'scaleApi', names: ['scale', 'bounds'] },
    ],
  });
  const model = scaffold.analyzeFixture(BIGINT_SOURCE);
  const planPath = 'lint/split-plans/bigint.json';
  return { plan, model, planPath, ...emitCjs({ source: BIGINT_SOURCE, model, plan, planPath }) };
}

test('bigint: an unchanged move holding bigint literals verifies OK instead of failing to serialise', () => {
  const split = splitBigints();
  const result = verifyTree({
    plan: split.plan,
    originalSource: BIGINT_SOURCE,
    model: split.model,
    tree: treeFrom(split.files),
    planPath: split.planPath,
  });
  assert.equal(result.lines.filter((line) => !line.endsWith(' OK')).length, 0, result.lines.join('\n'));
  assert.equal(result.ok, true);
  for (const name of ['maskOf', 'scale', 'bounds']) {
    assert.ok(result.lines.includes(`move-only: ${name} OK`), result.lines.join('\n'));
  }
  // The literals travel verbatim (raw source text), never re-serialised through a double.
  assert.ok(split.files.get('app/bigint/parts/01-mask.js').includes('0xffffffffffffffffn'), 'fixture shape changed');
  assert.ok(split.files.get('app/bigint/parts/02-scale.js').includes('9007199254740993n'), 'fixture shape changed');
});

test('bigint: a changed bigint value is a move-only DIFF, and never compares equal to a number or a string', () => {
  const split = splitBigints();
  const partRel = 'app/bigint/parts/02-scale.js';
  const tampered = new Map(split.files);
  tampered.set(partRel, split.files.get(partRel).replace('9007199254740993n', '9007199254740994n'));
  assert.notEqual(tampered.get(partRel), split.files.get(partRel), 'fixture shape changed');

  const result = verifyTree({
    plan: split.plan, originalSource: BIGINT_SOURCE, model: split.model, tree: treeFrom(tampered), planPath: split.planPath,
  });
  assert.equal(result.ok, false);
  assert.ok(result.lines.some((line) => line.startsWith(`verify: ${partRel} DIFF `)), result.lines.join('\n'));
  const moveOnly = result.lines.filter((line) => line.startsWith('move-only: scale'));
  assert.equal(moveOnly.length, 1, result.lines.join('\n'));
  assert.match(moveOnly[0], /^move-only: scale DIFF at declaration\./);

  // Same digits, different literal TYPE: the stand-in is typed, so it can never be confused with the
  // `number` spelling of the same text (which loses the low bit above 2^53) or with a string.
  const normalized = (source) => JSON.stringify(normalizeAst(findDeclaration([acornParse(source)], 'scale'), { prefixes: ['S.'] }));
  const bigint = normalized('function scale(step) { return step * 9007199254740993n; }');
  assert.notEqual(bigint, normalized('function scale(step) { return step * 9007199254740993; }'));
  assert.notEqual(bigint, normalized("function scale(step) { return step * '9007199254740993'; }"));
  assert.notEqual(bigint, normalized('function scale(step) { return step * 9007199254740993n + 1n; }'));
});

test('bigint: the JSON-safe stand-in is deterministic and the source AST is never mutated', () => {
  const ast = acornParse(BIGINT_SOURCE);
  const node = findDeclaration([ast], 'scale');
  const literal = node.body.body[0].argument.right;
  assert.equal(literal.type, 'Literal', 'fixture shape changed');
  assert.equal(typeof literal.value, 'bigint', 'fixture shape changed');

  const options = { prefixes: ['S.'], expandShorthand: true };
  const first = normalizeAst(node, options);
  const second = normalizeAst(node, options);
  assert.equal(JSON.stringify(first), JSON.stringify(second), 'normalising twice must agree byte for byte');
  assert.notEqual(first, second, 'each call returns its own tree');
  // A typed, base-10 stand-in: exact above 2^53, so it cannot be a Number() round-trip.
  assert.ok(JSON.stringify(first).includes('"$bigint":"9007199254740993"'), JSON.stringify(first));
  // ... and the caller's AST still holds the native bigint, unmutated and un-decorated.
  assert.equal(literal.value, 9007199254740993n);
  assert.equal(literal.raw, '9007199254740993n');
  assert.equal(literal.bigint, '9007199254740993');
  assert.equal(Object.prototype.hasOwnProperty.call(literal, '$bigint'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(node, '$bigint'), false);
});

test('the move-only normaliser strips the S./alias namespaces and expands object shorthand', () => {
  const original = fs.readFileSync(path.join(FIXTURE_DIR, 'mutable-let.js'), 'utf8');
  const model = scaffold.analyzeFixture(original);
  const plan = scaffold.planFromSpec({
    source: original,
    entry: 'app/mutable-let.js',
    layoutDir: 'app/mutable-let',
    cap: CAP,
    parts: [{ id: '01-lib', alias: 'lib', names: ['bump', 'observe'] }],
    state: { mutable: ['counter'], pure: ['LABEL'] },
  });
  const { files } = emitCjs({ source: original, model, plan, planPath: 'p.json' });
  const prefixes = ['S.', 'lib.'];
  const originalNode = findDeclaration([acornParse(original)], 'observe');
  const emittedNode = findDeclaration([acornParse(files.get('app/mutable-let/parts/01-lib.js'))], 'observe');
  assert.ok(originalNode && emittedNode);
  const left = normalizeAst(originalNode, { prefixes });
  const right = normalizeAst(emittedNode, { prefixes, expandShorthand: true });
  assert.equal(JSON.stringify(left), JSON.stringify(right));
  // ... and the raw (unexpanded) comparison is NOT equal, i.e. the expansion is doing real work.
  const raw = normalizeAst(emittedNode, { prefixes });
  assert.notEqual(JSON.stringify(left), JSON.stringify(raw));
});

function acornParse(source) {
  const acorn = require('../node_modules/acorn');
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
}

test('compareBytes names the first differing byte offset', () => {
  assert.equal(compareBytes('abc', 'abc'), 'OK');
  assert.equal(compareBytes('abc', null), 'MISSING');
  assert.equal(compareBytes('abc', 'abd'), 'DIFF 2');
  assert.equal(compareBytes('abc', 'ab'), 'DIFF 2');
  assert.equal(compareBytes('ab', 'abc'), 'DIFF 2');
});

// --- the CLI paths (runApply / runVerify) against a real git repo --------------------------------

function makeSplitRepo(t) {
  const source = fs.readFileSync(path.join(FIXTURE_DIR, 'cycle.js'), 'utf8');
  const root = tempRoot(t, 'split-cli-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'app', 'cycle.js'), source);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'fixture@example.com']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);

  const model = scaffold.analyzeFixture(source);
  const plan = scaffold.planFromSpec({
    source,
    entry: 'app/cycle.js',
    layoutDir: 'app/cycle',
    cap: CAP,
    parts: [
      { id: '01-even', alias: 'evenApi', names: ['even'] },
      { id: '02-odd', alias: 'oddApi', names: ['odd', 'run'] },
    ],
    state: { mutable: ['steps'] },
  });
  const planPath = path.join(root, 'plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  return { root, repo, source, model, plan, planPath };
}

test('runVerify --tree accepts the tree runApply --dry-run wrote', (t) => {
  const fixture = makeSplitRepo(t);
  const dry = path.join(fixture.root, 'dry');
  const applied = runApply(['--plan', fixture.planPath, '--dry-run', dry], { model: fixture.model, cwd: fixture.repo });
  assert.equal(applied.code, 0);

  const { result, output } = captureStdout(() => runVerify(['--plan', fixture.planPath, '--tree', dry], { model: fixture.model, cwd: fixture.repo }));
  assert.equal(result.code, 0, output);
  assert.ok(output.split('\n').every((line) => line === '' || line.endsWith(' OK')), output);

  // The split tree really runs, in its dry-run home.
  assert.equal(
    execFileSync(process.execPath, [RUN_FIXTURE, path.join(dry, 'app', 'cycle.js')], { encoding: 'utf8' }),
    execFileSync(process.execPath, [RUN_FIXTURE, path.join(fixture.repo, 'app', 'cycle.js')], { encoding: 'utf8' }),
  );
  // ... and state.js loads on its own.
  execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(dry, 'app', 'cycle', 'state.js'))})`]);
});

test('runVerify --tree fails on a byte flipped in the tree', (t) => {
  const fixture = makeSplitRepo(t);
  const dry = path.join(fixture.root, 'dry');
  runApply(['--plan', fixture.planPath, '--dry-run', dry], { model: fixture.model, cwd: fixture.repo });
  const partPath = path.join(dry, 'app', 'cycle', 'parts', '02-odd.js');
  const text = fs.readFileSync(partPath, 'utf8');
  fs.writeFileSync(partPath, `${text.slice(0, 4)}x${text.slice(5)}`);

  const { result, output } = captureStdout(() => runVerify(['--plan', fixture.planPath, '--tree', dry], { model: fixture.model, cwd: fixture.repo }));
  assert.equal(result.code, 1, output);
  assert.match(output, /^verify: app\/cycle\/parts\/02-odd\.js DIFF 4$/m);
});

test('runVerify --staged reads the original from HEAD and the target from the index', (t) => {
  const fixture = makeSplitRepo(t);
  runApply(['--plan', fixture.planPath], { model: fixture.model, cwd: fixture.repo });
  git(fixture.repo, ['add', '-A']);
  const { result, output } = captureStdout(() => runVerify(['--plan', fixture.planPath, '--staged'], { model: fixture.model, cwd: fixture.repo }));
  assert.equal(result.code, 0, output);

  // A staged edit to a part is caught, and a staged part that no longer parses is a DIFF line, not a crash.
  fs.writeFileSync(path.join(fixture.repo, 'app', 'cycle', 'parts', '01-even.js'), 'not the emitted file\n');
  git(fixture.repo, ['add', '-A']);
  const broken = captureStdout(() => runVerify(['--plan', fixture.planPath, '--staged'], { model: fixture.model, cwd: fixture.repo }));
  assert.equal(broken.result.code, 1, broken.output);
  assert.match(broken.output, /^move-only: even DIFF at unparseable:app\/cycle\/parts\/01-even\.js/m);
});

test('runVerify --commit reads the original from <sha>^ and the target from the commit', (t) => {
  const fixture = makeSplitRepo(t);
  runApply(['--plan', fixture.planPath], { model: fixture.model, cwd: fixture.repo });
  git(fixture.repo, ['add', '-A']);
  git(fixture.repo, ['commit', '-q', '-m', 'split']);
  const sha = git(fixture.repo, ['rev-parse', 'HEAD']).trim();
  const { result, output } = captureStdout(() => runVerify(['--plan', fixture.planPath, '--commit', sha], { model: fixture.model, cwd: fixture.repo }));
  assert.equal(result.code, 0, output);
});

// --- dual mode: `verify --plan P --tree D` on a dual-mode browser-iife split ---------------------------
//
// The dual entry is a Node loader and the moved code reaches CommonJS through the core object's seam, so
// verify has to re-derive BOTH halves from the original bytes: the dual-mode wrappers, the loader, the
// container tag edit and the namespace object on `globalThis`. A moved `require('./x')` is compared from
// the ENTRY's directory (the manifest's `dualMode`), never from the part's.
//
// The fixture is written into the temp repo rather than checked in: the test-file-count ceiling is at its
// limit, so this file must not add one under tests/fixtures/.
const DUAL_SOURCE = [
  '(function () {',
  "  'use strict';",
  "  const dep = typeof require === 'function' ? require('./dual-dep') : null;",
  '',
  '  function label() {',
  "    return typeof module !== 'undefined' && module.exports ? 'node-dep' : 'browser';",
  '  }',
  '',
  '  function run() {',
  "    return label() + ':' + (dep ? dep.bump() : -1);",
  '  }',
  '',
  '  const api = { label: label, run: run };',
  "  if (typeof window !== 'undefined') window.DualFixture = api;",
  "  if (typeof module !== 'undefined' && module.exports) module.exports = api;",
  '})();',
  '',
].join('\n');
const DUAL_DEP_SOURCE = [
  "'use strict';",
  'let bumps = 0;',
  'module.exports = { bump: function () { bumps += 1; return bumps * 10; } };',
  '',
].join('\n');
const DUAL_PAGE = `<!doctype html>\n<html><body>\n<script src="js/dual-fixture.js?v=__CTM_ASSET_EPOCH__"></script>\n</body></html>\n`;
const SPLIT = path.join(REPO, 'tools', 'split-file.js');

function splitCli(cwd, args) {
  return execFileSync(process.execPath, [SPLIT, ...args], { cwd, encoding: 'utf8' });
}

function splitStatus(cwd, args) {
  const result = spawnSync(process.execPath, [SPLIT, ...args], { cwd, encoding: 'utf8' });
  return { code: result.status, out: `${result.stdout || ''}${result.stderr || ''}` };
}

test('verify --tree accepts a dual-mode browser-iife split and refuses a tampered part', (t) => {
  const root = tempRoot(t, 'split-dual-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'public', 'js'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'public', 'js', 'dual-fixture.js'), DUAL_SOURCE);
  fs.writeFileSync(path.join(repo, 'public', 'js', 'dual-dep.js'), DUAL_DEP_SOURCE);
  fs.writeFileSync(path.join(repo, 'public', 'index.html'), DUAL_PAGE);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'fixture@example.com']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);

  const planPath = path.join(root, 'plan.json');
  splitCli(repo, ['plan', 'public/js/dual-fixture.js', '--out', planPath, '--target', '12', '--name', 'DualFixture']);
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  assert.equal(plan.kind, 'browser-iife');

  const dry = path.join(root, 'dry');
  assert.match(splitCli(repo, ['apply', '--plan', planPath, '--dry-run', dry]), /browser-iife DualFixture/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dry, 'lint', 'split-manifests', 'public-js-dual-fixture.js.json'), 'utf8'));
  assert.equal(manifest.dualMode, true);

  // The dual tree really is a Node module before verify is asked about it. The dep is placed ONLY beside
  // the entry (it is not split output), so the load proves the moved `require('./dual-dep')` still
  // resolves from the ENTRY's directory -- a rebased specifier would look under `parts/` and fail.
  fs.copyFileSync(path.join(repo, 'public', 'js', 'dual-dep.js'), path.join(dry, 'public', 'js', 'dual-dep.js'));
  // A CHILD process loads it: a computed `require()` in this file would be a new undeclared site for
  // tools/dynamic-require-lint.js, whose baseline (tests/dynamic-requires.json) must not be widened.
  const loaded = execFileSync(process.execPath, ['-e', 'process.stdout.write(require(process.env.SPLIT_PROBE_ENTRY).run());'], {
    encoding: 'utf8',
    env: { ...process.env, SPLIT_PROBE_ENTRY: path.join(dry, 'public', 'js', 'dual-fixture.js') },
  });
  assert.equal(loaded, 'node-dep:10');

  const accepted = splitStatus(repo, ['verify', '--plan', planPath, '--tree', dry]);
  assert.equal(accepted.code, 0, accepted.out);
  assert.ok(accepted.out.split('\n').every((line) => line === '' || line.endsWith(' OK')), accepted.out);
  // The two files this kind only EDITS are byte-compared as well, so a lost tag or a wrong loader fails.
  assert.ok(accepted.out.includes('verify: public/js/dual-fixture.js OK'), accepted.out);
  assert.ok(accepted.out.includes('verify: public/index.html OK'), accepted.out);
  assert.ok(accepted.out.includes('move-only: label OK'), accepted.out);

  // One flipped byte in a moved part is a DIFF at that byte offset, not a pass.
  const partRel = `public/js/dual-fixture/parts/${plan.parts[0].id}.js`;
  const partPath = path.join(dry, partRel);
  const text = fs.readFileSync(partPath, 'utf8');
  fs.writeFileSync(partPath, `${text.slice(0, 6)}x${text.slice(7)}`);
  const tampered = splitStatus(repo, ['verify', '--plan', planPath, '--tree', dry]);
  assert.equal(tampered.code, 1, tampered.out);
  assert.ok(tampered.out.includes(`verify: ${partRel} DIFF 6`), tampered.out);
});

test('the closure policy compares modulo the split entry\'s dynamicSites records, byte-exact otherwise', () => {
  const { compareClosurePolicy } = require('../tools/split-file/verify');
  const opts = { entry: 'app/entry.js', layoutDir: 'app/entry' };
  const base = { sourceBindings: { 'app/entry.js': 'a', 'app/entry/parts/01.js': 'b' }, dynamicSites: [
    { file: 'app/entry.js', occurrence: 1, expressionAstSha256: '0'.repeat(64) },
    { file: 'lib/other.js', occurrence: 1, expressionAstSha256: '1'.repeat(64) },
  ] };
  const rekeyed = { ...base, dynamicSites: [
    { file: 'app/entry/parts/01.js', occurrence: 1, expressionAstSha256: '2'.repeat(64) },
    { file: 'lib/other.js', occurrence: 1, expressionAstSha256: '1'.repeat(64) },
  ] };
  assert.equal(compareClosurePolicy(JSON.stringify(base), JSON.stringify(rekeyed), opts), 'OK');
  const otherTouched = { ...rekeyed, dynamicSites: [rekeyed.dynamicSites[0], { ...rekeyed.dynamicSites[1], occurrence: 2 }] };
  assert.match(compareClosurePolicy(JSON.stringify(base), JSON.stringify(otherTouched), opts), /^DIFF \d+ \(json/);
  const bindingTouched = { ...rekeyed, sourceBindings: { ...rekeyed.sourceBindings, 'app/entry/parts/01.js': 'c' } };
  assert.match(compareClosurePolicy(JSON.stringify(base), JSON.stringify(bindingTouched), opts), /^DIFF/);
  assert.equal(compareClosurePolicy(null, JSON.stringify(base), opts).startsWith('DIFF'), true);
});

test('an explicit original tree verifies the captured input instead of the older HEAD', t => {
  const split = splitCycle(t);
  const { root, source, plan, model } = split;
  const planPath = path.join(root, split.planPath);
  const { files } = emitCjs({ source, model, plan, planPath });
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.test']);
  git(root, ['config', 'user.name', 'Fixture']);
  fs.mkdirSync(path.join(root, 'app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app/cycle.js'), '// older parent\n' + source);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'older parent']);
  fs.writeFileSync(path.join(root, 'app/cycle.js'), source);
  git(root, ['add', '-A']);
  const originalTree = git(root, ['write-tree']).trim();
  for (const [rel, text] of files) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, JSON.stringify(plan));
  let wrongParentRejected = false;
  try { wrongParentRejected = runVerify(['--plan', planPath, '--tree', '.'], { cwd: root }).code !== 0; }
  catch { wrongParentRejected = true; }
  assert.equal(wrongParentRejected, true);
  const proof = captureStdout(() => runVerify(['--plan', planPath, '--tree', '.',
    '--original-rev', originalTree], { cwd: root }));
  assert.equal(proof.result.code, 0, proof.output);
  assert.throws(() => runVerify(['--plan', planPath, '--tree', '.',
    '--original-rev', 'missing-revision'], { cwd: root }));
});


test('merge proof uses both real parents and refuses a split of a conflicted entry', t => {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const crypto = require('node:crypto');
  for (const conflict of [false, true]) {
    const root = tempRoot(t, 'split-merge-original-');
    const entry = 'app/owner.js';
    const file = path.join(root, entry);
    const source = ['function first() { return 1; }', ...Array(12).fill('// between declarations'),
      'function second() { return 2; }', ...Array(12).fill('// after declarations'),
      'module.exports = { first, second };', ''].join('\n');
    git(root, ['init', '-q']);
    git(root, ['config', 'user.email', 'fixture@example.test']);
    git(root, ['config', 'user.name', 'Fixture']);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'base']);
    const branch = git(root, ['symbolic-ref', '--short', 'HEAD']).trim();
    git(root, ['branch', 'peer']);
    fs.writeFileSync(file, source.replace('return 1', 'return 11'));
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'left']);
    git(root, ['checkout', '-q', 'peer']);
    fs.writeFileSync(file, source.replace(conflict ? 'return 1' : 'return 2', conflict ? 'return 111' : 'return 22'));
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'right']);
    git(root, ['checkout', '-q', branch]);
    const merged = spawnSync('git', ['merge', '--no-commit', '--no-ff', 'peer'],
      { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
    assert.equal(merged.status, conflict ? 1 : 0, merged.stdout + merged.stderr);
    const original = conflict ? source : fs.readFileSync(file, 'utf8');
    const model = analyze(original, { entry });
    const plan = makePlan(model, { entry, layoutDir: 'app/owner', target: 20, cap: 1500,
      sourceSha256: crypto.createHash('sha256').update(original).digest('hex') });
    const planPath = path.join(root, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify(plan));
    if (conflict) {
      assert.throws(() => runVerify(['--staged', '--merge-original', '--plan', planPath], { cwd: root }),
        /split entry conflicts in the original merge/);
      continue;
    }
    assert.match(original, /return 11/); assert.match(original, /return 22/);
    runApply(['--plan', planPath], { cwd: root });
    git(root, ['add', '-A']);
    assert.throws(() => runVerify(['--staged', '--plan', planPath], { cwd: root }), /source digest differs/);
    const proof = captureStdout(() => runVerify(['--staged', '--merge-original', '--plan', planPath], { cwd: root }));
    assert.equal(proof.result.code, 0, proof.output);

    // Once committed, the same proof runs against the merge commit's two parents.
    git(root, ['commit', '-qm', 'merge: split owner.js']);
    const committed = captureStdout(() => runVerify(['--commit', 'HEAD', '--merge-original', '--plan', planPath], { cwd: root }));
    assert.equal(committed.result.code, 0, committed.output);
    assert.throws(() => runVerify(['--commit', 'HEAD^1', '--merge-original', '--plan', planPath], { cwd: root }),
      /needs a two-parent merge; HEAD\^1 has 1 parent/);
    // A later revision cannot be proved: its original already holds the split, and the refusal says so.
    fs.writeFileSync(path.join(root, 'later.txt'), 'later\n');
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'later']);
    assert.throws(() => runVerify(['--commit', 'HEAD', '--plan', planPath], { cwd: root }),
      /already holds this split .*Verify the commit that made the split: --commit <split> \(add --merge-original/);
  }
});

function captureStderr(run) {
  const original = process.stderr.write;
  const chunks = [];
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const result = run();
    return { result, output: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

// A merge whose conflict is the SPLIT side against the unsplit one cannot be
// proved here -- the emitted files in the index are not the bytes a plan describes -- so `verify`
// refuses with the way forward instead of a raw re-split refusal, and main() reports it as exit 2
// with no stack trace.
test('--merge-original on a split-vs-unsplit merge exits 2 with guidance', (t) => {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const { main } = require('../tools/split-file.js');
  const crypto = require('node:crypto');
  const root = tempRoot(t, 'split-merge-guidance-');
  const entry = 'app/owner.js';
  const source = ['function first() { return 1; }', ...Array(12).fill('// between declarations'),
    'function second() { return 2; }', ...Array(12).fill('// after declarations'),
    'module.exports = { first, second };', ''].join('\n');
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.test']);
  git(root, ['config', 'user.name', 'Fixture']);
  fs.mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
  fs.writeFileSync(path.join(root, entry), source);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  // The unsplit side: an ordinary edit to the entry.
  git(root, ['checkout', '-q', '-b', 'edited']);
  fs.writeFileSync(path.join(root, entry), source.replace('return 1', 'return 11'));
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'edit']);
  // The split side: the entry replaced by its loader plus the emitted files and the manifest.
  git(root, ['checkout', '-q', '-b', 'split', base]);
  const model = analyze(source, { entry });
  const plan = makePlan(model, { entry, layoutDir: 'app/owner', target: 20, cap: 1500,
    sourceSha256: crypto.createHash('sha256').update(source).digest('hex') });
  const planPath = path.join('lint', 'split-plans', 'app-owner.json');
  fs.mkdirSync(path.dirname(path.join(root, planPath)), { recursive: true });
  fs.writeFileSync(path.join(root, planPath), `${JSON.stringify(plan, null, 2)}\n`);
  runApply(['--plan', path.join(root, planPath)], { cwd: root });
  assert.ok(fs.existsSync(path.join(root, 'lint', 'split-manifests', 'app-owner.js.json')), 'the split side holds the manifest');
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'split']);

  const merged = spawnSync('git', ['merge', '--no-commit', '--no-ff', 'edited'],
    { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(merged.status, 1, merged.stdout + merged.stderr);

  // main() takes its cwd from the process, so the invocation is made from the repo under test.
  const cwd = process.cwd();
  let code;
  let stderr;
  try {
    process.chdir(root);
    const run = captureStderr(() => main(['verify', '--staged', '--merge-original', '--plan', planPath]));
    code = run.result;
    stderr = run.output;
  } finally { process.chdir(cwd); }
  assert.equal(code, 2, stderr);
  assert.match(stderr, /split-file: split entry conflicts in the original merge: app\/owner\.js — HEAD holds the split, the other parent the unsplit file; a re-split cannot be proved inside this merge\. Keep the split side's loader and emitted files, port the other side's change into the emitted files without a new manifest \(tools\/logical-source\.js pairs it\), and commit the merge\./);
  assert.ok(!/\n\s+at /.test(stderr), `no stack frame in ${stderr}`);
});

// A non-dry-run cjs apply records the statement positions of the tree it
// just wrote, next to the manifest it wrote (a dry run writes nothing).
// A real case (the export sync module): a pure const whose multi-line initializer holds a line that
// reads like a header entry (`const fs = require('node:fs');` inside a template literal) is copied
// into the part header whole. The positions pass must take the whole copy, or the dropped range's
// surplus is miscounted and apply dies with "N statements do not fit M ranges".
test('apply records positions for a multi-line pure const whose body looks like a header entry', (t) => {
  const source = [
    "'use strict';",
    "const fs = require('node:fs');",
    'let calls = 0;',
    'const CHILD = `\'use strict\';',
    "const fs = require('node:fs');",
    "process.stdout.write('child');",
    '`;',
    "const LABEL = 'tmpl';",
    'const started = Date.now() + calls;',
    '',
    "function emitChild(dir) { calls += 1; fs.writeFileSync(dir + '/c.js', CHILD); return LABEL; }",
    '',
    'function other() { return CHILD.length; }',
    '',
    'module.exports = { emitChild, other, started };',
    '',
  ].join('\n');
  const root = tempRoot(t);
  const entry = 'app/tmpl.js';
  const planPath = path.join('lint', 'split-plans', 'app-tmpl.json');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const plan = makePlan(analyze(source, { entry }), { entry, layoutDir: 'app/tmpl', target: 14, cap: CAP });
  assert.ok(plan.state.pure.includes('CHILD'), 'the fixture must exercise a dropped multi-line pure const');
  assert.ok(plan.parts.length > 0, 'the fixture must move a reader of CHILD into a part');
  fs.mkdirSync(path.join(root, 'app'), { recursive: true });
  fs.writeFileSync(path.join(root, entry), source);
  fs.mkdirSync(path.join(root, 'lint', 'split-plans'), { recursive: true });
  fs.writeFileSync(path.join(root, planPath), `${JSON.stringify(plan, null, 2)}\n`);

  const run = spawnSync(process.execPath, [SPLIT, 'apply', '--plan', planPath], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^positions: lint\/split-positions\/app-tmpl\.js\.json$/m);
  const { readLogicalSource } = require('../tools/logical-source');
  const logical = readLogicalSource(entry, { root }).split('\n').filter((line) => !line.startsWith('// @@part ')).join('\n');
  assert.equal(logical, source, 'the logical view is the original, byte for byte, markers aside');
});

test('apply writes the statement-positions sidecar for a cjs split', (t) => {
  const crypto = require('node:crypto');
  const planPath = path.join('lint', 'split-plans', 'app-cycle.json');
  const { source, root, plan } = splitCycle(t, { planPath });
  fs.mkdirSync(path.dirname(path.join(root, 'app', 'cycle.js')), { recursive: true });
  fs.writeFileSync(path.join(root, 'app', 'cycle.js'), source);
  fs.mkdirSync(path.dirname(path.join(root, planPath)), { recursive: true });
  fs.writeFileSync(path.join(root, planPath), `${JSON.stringify(plan, null, 2)}\n`);

  const run = spawnSync(process.execPath, [SPLIT, 'apply', '--plan', planPath], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^positions: lint\/split-positions\/app-cycle\.js\.json$/m);
  const sidecarRel = 'lint/split-positions/app-cycle.js.json';
  const sidecar = JSON.parse(fs.readFileSync(path.join(root, sidecarRel), 'utf8'));
  assert.equal(sidecar.version, 1);
  assert.equal(sidecar.entry, 'app/cycle.js');
  assert.equal(sidecar.planSha256,
    crypto.createHash('sha256').update(fs.readFileSync(path.join(root, planPath))).digest('hex'));
  assert.deepEqual(Object.keys(sidecar.files).sort(), ['app/cycle/init/01.js', 'app/cycle/parts/01-even.js', 'app/cycle/parts/02-odd.js']);
  for (const file of Object.values(sidecar.files)) {
    assert.ok(file.blocks.length > 0 && file.decisions.length > 0);
  }
});

test('browser v2: batch verification covers shared companions, record and manifest bytes', () => {
  const verifier = require('../tools/split-file/verify');
  assert.equal(typeof verifier.verifyBrowserBatch, 'function');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan } = require('../tools/split-file/plan');
  const { sha256 } = require('../tools/split-file/emit-cjs');
  const { emitBrowserBatch } = require('../tools/split-file/emit-browser-iife');
  const entry = 'public/js/owner.js', source = '(function () { function run() { return 1; } window.Owner = run; })();\n';
  const model = analyze(source, { kind: 'browser-iife', entry });
  const planned = plan(model, { entry, sourceSha256: sha256(source) });
  const page = '<script src="js/owner.js?v=EPOCH"></script>';
  const companion = { text: page, sha256: sha256(page), mode: 0o644 };
  require('../tools/split-file/browser-delivery').bindPlanCompanions(planned, new Map([['public/index.html', companion]]));
  const families = [{ source, model, plan: planned, planPath: 'plan.json' }];
  const batch = emitBrowserBatch({ families, companions: new Map([['public/index.html', companion]]) });
  const baseTree = file => file === entry ? source : file === 'public/index.html' ? page : null;
  const tree = file => batch.files.get(file) ?? null;
  const correct = verifier.verifyBrowserBatch({ families, baseTree, tree });
  assert.equal(correct.ok, true, correct.lines.join('\n'));
  const manifest = batch.manifests.get(entry);
  for (const changed of ['public/index.html', manifest.logical.recordPath, 'lint/split-manifests/public-js-owner.js.json']) {
    const result = verifier.verifyBrowserBatch({ families, baseTree, tree: file => file === changed ? `${tree(file)} ` : tree(file) });
    assert.equal(result.ok, false, changed);
    assert.ok(result.lines.some(line => line.startsWith(`verify: ${changed} DIFF `)));
  }
});

// --- re-proving a family the ORIGINAL revision already split -------------------------------
//
// The two real browser-v2 families (packages/ctm/public/js/message-renderer.js and memda.js)
// were created by a commit that reached main through an owner merge, so the pre-commit proof never ran
// on them. The next commit that stages one of their manifests therefore meets an ORIGINAL revision
// whose entry file IS the v2 stub the emitter writes -- there is no unsplit pre-image left in HEAD for
// the analyzer to read (the analyzer refuses the stub outright).
//
// `verify --staged` re-derives the original source from the family's own provenance (plan of record,
// manifest, logical record, members), recovers the companions from the DELIVERED pages, re-emits, and
// byte-compares every owned output. That is a proof, not a fixed point: the plan pins sourceSha256, so
// a tampered member reconstructs to something other than the original bytes and emitBrowserBatch
// refuses it; and the manifest, the record, the entry and the pages are compared byte for byte.

const RESPLIT_ENTRY = 'public/js/owner.js';
const RESPLIT_PLAN = 'lint/split-plans/public-js-owner.json';
const RESPLIT_MANIFEST = 'lint/split-manifests/public-js-owner.js.json';
const RESPLIT_PAGE = '<!doctype html>\n<html><body>\n<script src="js/owner.js?v=EPOCH"></script>\n</body></html>\n';
const RESPLIT_SOURCE = [
  '(function () {',
  '  let calls = 0;',
  '',
  '  function alpha(value) { calls += 1; return value + 1; }',
  '  function beta(value) { return alpha(value) * 2; }',
  '  function gamma(value) { return beta(value) + alpha(value) + calls; }',
  '',
  '  window.Owner = { alpha: alpha, beta: beta, gamma: gamma };',
  '})();',
  '',
].join('\n');

function digestOf(text) {
  return require('node:crypto').createHash('sha256').update(text).digest('hex');
}

// The family as the merge left it: the same manifest, but every companion row still pins the WHOLE
// page (inputSha256/outputSha256) instead of the owned delivery region. The commit under test stages
// the canonical, region-pinned manifest and nothing else, which is what makes it the first commit that
// has to prove this family at all.
function resplitRepo(t) {
  const root = tempRoot(t, 'split-resplit-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'public', 'js'), { recursive: true });
  fs.writeFileSync(path.join(repo, RESPLIT_ENTRY), RESPLIT_SOURCE);
  fs.writeFileSync(path.join(repo, 'public/index.html'), RESPLIT_PAGE);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'fixture@example.com']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);

  splitCli(repo, ['plan', RESPLIT_ENTRY, '--out', RESPLIT_PLAN, '--target', '12', '--name', 'Owner']);
  assert.match(splitCli(repo, ['apply', '--plan', RESPLIT_PLAN]), /browser-iife Owner/);

  const canonical = fs.readFileSync(path.join(repo, RESPLIT_MANIFEST), 'utf8');
  const manifest = JSON.parse(canonical);
  assert.ok(manifest.browserFiles.length > 1 && manifest.companions.length > 0, 'the fixture must own members and a page');
  assert.deepEqual(manifest.companions.map(row => row.file), ['public/index.html']);
  const legacy = { ...manifest, companions: manifest.companions.map(row => ({
    file: row.file, role: row.role, mode: row.mode, originalTagOrAsset: row.originalTagOrAsset, queryToken: row.queryToken,
    inputSha256: digestOf(RESPLIT_PAGE), outputSha256: digestOf(fs.readFileSync(path.join(repo, row.file), 'utf8')),
  })) };
  fs.writeFileSync(path.join(repo, RESPLIT_MANIFEST), `${JSON.stringify(legacy, null, 2)}\n`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'split (pre-region-pin manifest)']);

  fs.writeFileSync(path.join(repo, RESPLIT_MANIFEST), canonical);
  git(repo, ['add', '-A']);
  assert.deepEqual(git(repo, ['diff', '--cached', '--name-only']).trim().split('\n'), [RESPLIT_MANIFEST],
    'the re-proof is asked for by the manifest alone');
  return { repo, manifest, canonical, record: manifest.logical.recordPath };
}

test('verify --staged re-proves a family the ORIGINAL revision already split', (t) => {
  const fixture = resplitRepo(t);
  const verify = () => splitStatus(fixture.repo, ['verify', '--staged', '--plan', RESPLIT_PLAN]);

  const accepted = verify();
  assert.equal(accepted.code, 0, accepted.out);
  // Every owned output is byte-compared -- the manifest, the logical record, the entry stub and the
  // members the commit did NOT touch included -- plus the named-declaration and logical-view proofs.
  for (const file of [RESPLIT_ENTRY, RESPLIT_MANIFEST, fixture.record, ...fixture.manifest.browserFiles]) {
    assert.ok(accepted.out.includes(`verify: ${file} OK`), `${file} in:\n${accepted.out}`);
  }
  assert.ok(accepted.out.includes(`logical: ${RESPLIT_ENTRY} OK`), accepted.out);
  assert.ok(!/DIFF|MISSING|UNEXPLAINED|STILL-PRESENT/.test(accepted.out), accepted.out);

  // One mutation at a time, staged and then restored, so every negative starts from the accepted index.
  const tamper = (rel, text) => {
    const original = fs.readFileSync(path.join(fixture.repo, rel), 'utf8');
    assert.notEqual(text, original, `the tamper must change ${rel}`);
    fs.writeFileSync(path.join(fixture.repo, rel), text);
    git(fixture.repo, ['add', '--', rel]);
    const result = splitStatus(fixture.repo, ['verify', '--staged', '--plan', RESPLIT_PLAN]);
    fs.writeFileSync(path.join(fixture.repo, rel), original);
    git(fixture.repo, ['add', '--', rel]);
    return result;
  };
  const expectRefusal = (label, rel, text) => {
    const result = tamper(rel, text);
    assert.notEqual(result.code, 0, `${label} was admitted:\n${result.out}`);
    return result;
  };

  // The region pin is required and is re-checked against the delivered page.
  expectRefusal('a tampered regionSha256', RESPLIT_MANIFEST, fixture.canonical.replace(/"regionSha256": "[a-f0-9]+"/, '"regionSha256": "deadbeef"'));
  // A member the commit never touched is still proved: the reconstruction must BE the pinned original.
  const member = fixture.manifest.browserFiles.find(file => file.includes('/parts/'));
  expectRefusal('a tampered member', member,
    fs.readFileSync(path.join(fixture.repo, member), 'utf8').replace('// @split-browser-generated v2 wrapper', '// @split-browser-generated v2 WRAPPER'));
  expectRefusal('a tampered logical record', fixture.record,
    fs.readFileSync(path.join(fixture.repo, fixture.record), 'utf8').replace(/("sourceSha256": ")[a-f0-9]{8}/, '$1deadbeef'));
  expectRefusal('a tampered entry stub', RESPLIT_ENTRY,
    fs.readFileSync(path.join(fixture.repo, RESPLIT_ENTRY), 'utf8').replace('// @split-browser-entry v2', '// @split-browser-entry v3'));
  // ... and the owned region of the delivered page, though the whole page is not the pin.
  const delivered = fs.readFileSync(path.join(fixture.repo, 'public/index.html'), 'utf8');
  expectRefusal('a tampered delivery group', 'public/index.html', delivered.replace('v=EPOCH', 'v=OTHER'));

  // An unrelated edit OUTSIDE the owned region is admitted: the pin binds the group, not the page.
  const unrelated = tamper('public/index.html', `${delivered}<!-- unrelated -->\n`);
  assert.equal(unrelated.code, 0, unrelated.out);
});

// The split-commit exemption runs `verify --staged --plan <plan>`, so the family proof
// must bind the program the INDEX carries -- what the staged plan has to reproduce -- not the program of
// `originalRev` (the parent). Before the fix `familyOf` was fed `originalRev`'s program, which for a
// cohort the ORIGINAL revision already split is the pre-re-pin split, while the staged plan pinned the
// re-pinned one, and every commit touching a classic member was refused with `BC-SOURCE: unbound
// original`. The program here stays under the authored-function ceiling on purpose: the proof under test
// is the source binding, not the function ledger.
test('verify --staged re-proves a classic cohort the ORIGINAL revision already split', t => {
  const root = tempRoot(t, 'classic-staged-');
  const ctm = projectDirs(REPO).ctm;
  const entry = `${ctm}/public/js/app/staged-counter.js`;
  const member = `${entry.slice(0, -3)}/parts/01.js`;
  const planPath = path.join('lint', 'split-plans', `${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`);
  const program = 'var count = 0;\nfunction increment() {\n  count += 1;\n  return count;\n}\n'
    + 'function decrement() {\n  count -= 1;\n  return count;\n}\nwindow.stagedCounter = { increment, decrement };\n';
  fs.mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
  fs.writeFileSync(path.join(root, entry), program);
  // `--staged` proves every ledger against the PARENT revision (the `--tree` form skips that stage), so
  // the fixture stands in for the ratchet file a real repository already holds. It stays empty: this
  // program has no function near the ceiling, which keeps the proof on the source binding.
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lint', 'function-size-baseline.json'), `${JSON.stringify({ version: 1, functions: {} }, null, 2)}\n`);
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'staged@example.invalid']);
  git(root, ['config', 'user.name', 'Staged']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'original program']);

  assert.equal(splitStatus(root, ['plan', entry, '--kind', 'browser-classic', '--target', '6', '--cap', '12']).code, 0, 'plan');
  assert.equal(splitStatus(root, ['apply', '--plan', planPath]).code, 0, 'apply');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'split cohort']);
  const pinned = JSON.parse(fs.readFileSync(path.join(root, planPath), 'utf8')).sourceSha256;

  // One member edit, then the supported re-pin. HEAD still carries the pre-edit split, so the index is
  // the only source that binds the re-pinned plan.
  fs.writeFileSync(path.join(root, member),
    fs.readFileSync(path.join(root, member), 'utf8').replace('var count = 0;', 'var count = 1;'));
  assert.equal(splitStatus(root, ['repin', entry]).code, 0, 'repin');
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(root, planPath), 'utf8')).sourceSha256, pinned,
    'the pin moves to the edited program');
  git(root, ['add', '-A']);

  const staged = splitStatus(root, ['verify', '--staged', '--plan', planPath]);
  assert.equal(staged.code, 0, staged.out);
  assert.ok(staged.out.includes(`verify: ${entry} OK`), staged.out);
  assert.ok(staged.out.includes(`plan: ${planPath} OK`), staged.out);
  assert.doesNotMatch(staged.out, /DIFF|MISSING|UNEXPLAINED/);
  assert.doesNotMatch(staged.out, /unbound original/);

  // ... and the proof really is the index: one byte appended to a staged member is refused, because the
  // program that member reassembles no longer hashes to the pin the staged plan carries.
  fs.appendFileSync(path.join(root, member), '\n');
  git(root, ['add', '-A']);
  const tampered = splitStatus(root, ['verify', '--staged', '--plan', planPath]);
  assert.notEqual(tampered.code, 0, tampered.out);
  assert.match(tampered.out, /unbound original/);
});

// `deriveClassicFunctionRelocations` re-derives the split from the PARENT revision's
// lint/function-size-baseline.json. For the split commit itself the parent is pre-split, so the ceiling
// is keyed by the ENTRY (`<entry>::<name>`) and the derivation relocates it to the member key. For any
// LATER revision -- which is exactly what `--staged` and `--commit <later>` are -- the parent already
// holds the relocated, member-keyed ceiling, so `ceilings[fromKey]` is undefined while `ceilings[toKey]`
// holds that function's OWN size, and the derivation refused a cohort that had not moved at all. The
// tolerance added is exactly "the from-key ceiling is absent AND the destination already holds THIS
// function's own size": an unchanged, already-relocated function is a no-op, never a refusal or a move.
function classicFunctionFamily(source, { entry = 'public/js/classic.js', target = 7, cap = 1200 } = {}) {
  const { analyzeClassic, planClassic } = require('../tools/split-file/analyze-browser-classic');
  const { emitClassicBatch } = require('../tools/split-file/emit-browser-classic');
  const { sha256 } = require('../tools/split-file/browser-common');
  const { sortValue } = require('../tools/split-file.js');
  const { functionsIn } = require('../tools/split-file/browser-provenance');
  const model = analyzeClassic(source, { entry });
  const plan = planClassic(model, { entry, target, cap });
  const planBytes = `${JSON.stringify(sortValue(plan), null, 2)}\n`;
  const batch = emitClassicBatch({ families: [{ source, model, plan, planSha256: sha256(planBytes), planBytes }] });
  return { source, model, plan, manifest: batch.manifests.get(entry), files: new Map(batch.files), functionsIn };
}

function classicRelocate(family, baseline) {
  const { deriveClassicFunctionRelocations } = require('../tools/split-file/classic-function-origins');
  return deriveClassicFunctionRelocations({ source: family.source, model: family.model, plan: family.plan,
    manifest: family.manifest, files: family.files, baseline });
}

// A function whose own-lines sit over DEFAULT_LIMIT (200), so "unbaselined" is a real refusal rather
// than a size that needs no ceiling at all.
function overLimitFunction() {
  const own = 205;
  const source = `function bigFunction() {\n${Array.from({ length: own - 2 }, () => '  counter += 1;').join('\n')}\n}\n`;
  const family = classicFunctionFamily(source, { target: 210, cap: 260 });
  const [fn] = family.functionsIn(family.source);
  assert.equal(fn.own, own, 'the fixture function must sit over the 200 own-line limit');
  const fromKey = `${family.plan.entry}::${fn.keyName}`;
  const toKey = `${family.plan.chunks[0].file}::${fn.keyName}`;
  assert.notEqual(fromKey, toKey);
  return { own, family, fromKey, toKey };
}

test('an already-relocated classic cohort is a no-op, not an unbaselined refusal', () => {
  const { own, family, fromKey, toKey } = overLimitFunction();

  // The split commit's own view: the parent baseline is pre-split (entry-keyed), so exactly one move is
  // recorded and nothing is refused.
  const split = classicRelocate(family, { functions: { [fromKey]: own } });
  assert.deepEqual(split.refusals, []);
  assert.deepEqual(split.moves.map(move => [move.fromKey, move.toKey, move.oldOwn, move.ceiling]),
    [[fromKey, toKey, own, own]]);

  // A LATER revision's view: the parent baseline is already member-keyed, so the entry ceiling is absent
  // while the destination holds this function's own size. That cohort has not moved: no refusal, no move.
  const later = classicRelocate(family, { functions: { [toKey]: own } });
  assert.deepEqual(later.refusals, [], 'an already-relocated cohort must not be refused');
  assert.deepEqual(later.moves, [], 'the ledger already records the relocation: nothing moves');
  assert.deepEqual(later.retiredKeys, []);
  assert.deepEqual(later.generated, []);
});

test('the already-relocated tolerance never swallows a genuine unbaselined or occupied refusal', () => {
  const { own, family, fromKey, toKey } = overLimitFunction();

  // Genuinely unbaselined -- no ceiling at EITHER key -- is still refused.
  const unbaselined = classicRelocate(family, { functions: {} });
  assert.ok(unbaselined.refusals.some(row => /unbaselined authored function/.test(row.detail)),
    JSON.stringify(unbaselined.refusals));
  assert.deepEqual(unbaselined.moves, []);

  // A destination key that holds a DIFFERENT function's ceiling is not this function's own size, so the
  // entry-keyed split still fails the occupied-destination check.
  const occupied = classicRelocate(family, { functions: { [fromKey]: own, [toKey]: own + 7 } });
  assert.ok(occupied.refusals.some(row => /occupied destination ceiling/.test(row.detail)),
    JSON.stringify(occupied.refusals));
  assert.deepEqual(occupied.moves, []);

  // ... and a value at the destination that is not this function's own size is not tolerated either.
  const foreign = classicRelocate(family, { functions: { [toKey]: own + 7 } });
  assert.ok(foreign.refusals.some(row => /unbaselined authored function/.test(row.detail)),
    JSON.stringify(foreign.refusals));
});
