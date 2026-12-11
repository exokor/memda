'use strict';

// tools/function-size-lint.js: own-lines ratchet (new oversized function fails, baselined growth fails,
// shrink is stale, a4Section wrappers ignored, nested functions subtracted, keys independent of line numbers).
// Runs the real bin against a temp project with limit 10.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');

const BIN = binScript('function-size-lint.js', __dirname);
const { scan, measureSource } = require('../tools/function-size-lint');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const body = (n) => Array.from({ length: n }, (_, i) => `  const v${i} = ${i};`).join('\n');
// a function with exactly `own` own-lines (header + body + closing brace)
const fn = (name, own) => `function ${name}() {\n${body(own - 2)}\n}\n`;

function makeProject(files, baseline) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'function-size-lint-'));
  fs.mkdirSync(path.join(root, 'lint'));
  fs.writeFileSync(path.join(root, 'lint', 'function-size.config.json'), JSON.stringify({ roots: ['src'], exclude: ['tests', '*.test.js'], limit: 10, baselinePath: 'function-size-baseline.json' }));
  if (baseline) fs.writeFileSync(path.join(root, 'lint', 'function-size-baseline.json'), JSON.stringify({ version: 1, functions: baseline }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function run(root, ...extra) {
  return spawnSync(process.execPath, [BIN, '--config', path.join(root, 'lint', 'function-size.config.json'), ...extra], { encoding: 'utf8', cwd: root });
}

function withProject(files, baseline, fnBody) {
  const root = makeProject(files, baseline);
  try { return fnBody(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('a new function over the limit fails and names file:line', () => withProject({ 'src/a.js': fn('big', 12) }, { }, (root) => {
  const r = run(root);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /src\/a\.js::big: 12 own-lines exceeds limit 10 and is not baselined/);
  assert.match(r.stderr, /src\/a\.js:1/);
}));

test('a function at the limit passes', () => withProject({ 'src/a.js': fn('ok', 10) }, {}, (root) => {
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[function-size-lint\] ok/);
}));

test('a baselined function that grows past its ceiling fails', () => withProject({ 'src/a.js': fn('big', 14) }, { 'src/a.js::big': 12 }, (root) => {
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /14 own-lines exceeds baseline ceiling 12 \(delta \+2\)/);
}));

test('a baselined function at its ceiling passes', () => withProject({ 'src/a.js': fn('big', 12) }, { 'src/a.js::big': 12 }, (root) => {
  assert.equal(run(root).status, 0);
}));

test('a shrunk or deleted baselined function is stale: warns, and fails only with --strict-stale', () => withProject({ 'src/a.js': fn('big', 8) }, { 'src/a.js::big': 12, 'src/gone.js::old': 30 }, (root) => {
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ratchet down: run --write-baseline \(2 stale entries\)/);
  assert.equal(run(root, '--strict-stale').status, 1);
}));

test('a4Section wrappers are never measured, the functions inside them are', () => withProject({
  'src/sec.js': `module.exports = function a4Section(srv) {\n${body(30)}\n  function inner() {\n${body(12)}\n  }\n};\n`,
}, {}, (root) => {
  const r = run(root);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /a4Section/);
  assert.match(r.stderr, /src\/sec\.js::inner: 14 own-lines/);
}));

test('nested functions are subtracted from the outer function own-lines', () => withProject({
  // outer: 3 own lines + inner of 12 lines = 15 total; own-lines 3 passes, inner (12) fails
  'src/n.js': `function outer() {\n  const a = 1;\n${fn('inner', 12)}}\n`,
}, {}, (root) => {
  const r = run(root);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /outer: /);
  assert.match(r.stderr, /src\/n\.js::outer>inner: 12 own-lines/);
}));

test('a one-line callback sharing a line with parent code does not hide that line (304-line probe)', () => withProject({
  'src/p.js': `function probe(xs, r) {\n${Array.from({ length: 300 }, () => '  r.push(xs.map((a) => a));').join('\n')}\n  return r;\n}\n`,
}, {}, (root) => {
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /src\/p\.js::probe: 303 own-lines/);
}));

test('a multi-line nested function is still subtracted, its opening and closing lines are not', () => withProject({
  // outer 13 lines (over the limit of 10 unless the nested interior is subtracted), inner 10 lines: outer own = 5
  'src/m.js': `function outer() {\n  const a = 1;\n  const inner = () => {\n${body(8)}\n  };\n}\n`,
}, {}, (root) => {
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
}));

test('keys do not depend on line numbers and duplicate names get ordinals', () => withProject({
  'src/d.js': `${fn('dup', 12)}${fn('dup', 13)}`,
}, null, (root) => {
  assert.equal(run(root, '--write-baseline').status, 0);
  const file = path.join(root, 'lint', 'function-size-baseline.json');
  const first = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(first.functions, { 'src/d.js::dup#1': 12, 'src/d.js::dup#2': 13 });
  fs.writeFileSync(path.join(root, 'src', 'd.js'), `// inserted\n// lines\nconst x = 1;\n${fn('dup', 12)}${fn('dup', 13)}`);
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /ratchet down/);
}));

test('--write-baseline refuses growth without --allow-grow and leaves the file untouched', () => withProject({ 'src/a.js': fn('big', 14) }, { 'src/a.js::big': 12 }, (root) => {
  const file = path.join(root, 'lint', 'function-size-baseline.json');
  const before = fs.readFileSync(file, 'utf8');
  const r = run(root, '--write-baseline');
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(run(root, '--write-baseline', '--allow-grow').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).functions['src/a.js::big'], 14);
}));

test('tests, *.test.js and non-js files are out of scope', () => withProject({
  'src/tests/x.js': fn('big', 20),
  'src/y.test.js': fn('big', 20),
  'src/z.txt': fn('big', 20),
}, {}, (root) => {
  assert.equal(run(root).status, 0);
}));

test('an A4 split entry is measured as its virtual text under the entry path; its sections are not scanned', () => withProject({
  // The entry as the destination carries it: a marker plus the link, the bodies in its section file.
  'src/entry.js': '// @a4-link-begin -- generated\nmodule.exports = require(\'./entry/part-01.js\');\n',
  'src/entry/part-01.js': `function a4Section(srv) {\n${fn('big', 12)}}\n`,
  'src/plain.js': fn('other', 12),
}, {}, (root) => {
  const config = { roots: ['src'], exclude: [], limit: 10 };
  const seen = [];
  const loadA4State = (abs) => {
    seen.push(path.relative(root, abs));
    return { vText: `// whole file\n${fn('big', 12)}`, sections: [{ id: 'part-01', file: path.join(root, 'src', 'entry', 'part-01.js'), mode: 'link' }] };
  };
  const { over } = scan({ config, projectRoot: root, loadA4State });
  // The unsplit key, not `src/entry/part-01.js::big`: one baseline serves the whole and the split tree.
  assert.deepEqual([...over.keys()].sort(), ['src/entry.js::big', 'src/plain.js::other']);
  assert.equal(over.get('src/entry.js::big').own, 12);
  assert.equal(over.get('src/entry.js::big').line, 2, 'a reported line is a virtual-text line');
  assert.deepEqual(seen, ['src/entry.js'], 'only a file carrying the marker is composed');
}));

test('a file without an A4 marker never loads the split codemod', () => withProject({ 'src/a.js': fn('big', 12) }, {}, (root) => {
  const { over } = scan({ config: { roots: ['src'], exclude: [], limit: 10 }, projectRoot: root, loadA4State: () => { throw new Error('must not be called'); } });
  assert.deepEqual([...over.keys()], ['src/a.js::big']);
}));

const OLD_KEY = 'src/old.js::oldFactory>request';
const NEW_KEY = 'src/new.js::newFactory>request';
const BASELINE = 'lint/function-size-baseline.json';

function fixtureGit(root, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    cwd: root, env: sanitizedGitEnv(), encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function withRelocation(fnBody, options = {}) {
  const request = options.request || fn('request', 447);
  const oldSource = `function oldFactory() {\n${request}}\n`;
  const root = makeProject({ 'src/old.js': oldSource }, {});
  try {
    const baseline = options.baseline || {
      version: 1, reason: 'retain prose, ordering and formatting', metadata: { owner: 'lead', flags: [true, null] },
      functions: { 'src/unrelated.js::first': 211, [OLD_KEY]: 447, 'src/unrelated.js::last': 220 },
    };
    fs.writeFileSync(path.join(root, BASELINE), typeof baseline === 'string' ? baseline : `${JSON.stringify(baseline, null, 3)}\n`);
    if (options.beforeCommit) options.beforeCommit(root);
    fixtureGit(root, 'init', '--quiet', '--object-format=sha1');
    fixtureGit(root, 'add', '.');
    fixtureGit(root, 'commit', '--quiet', '--no-gpg-sign', '-m', 'pinned fixture');
    const base = fixtureGit(root, 'rev-parse', 'HEAD');
    fs.unlinkSync(path.join(root, 'lint/function-size.config.json'));
    fs.writeFileSync(path.join(root, 'src/old.js'), 'module.exports = {};\n');
    fs.writeFileSync(path.join(root, 'src/new.js'), `function newFactory() {\n${request}}\n`);
    const previousCwd = process.cwd();
    try {
      process.chdir(root);
      return fnBody({ root, base, request, oldSource, baselinePath: path.join(root, BASELINE) });
    } finally { process.chdir(previousCwd); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function relocate(fixture, overrides = {}) {
  const args = overrides.args || ['--relocate-function', `${OLD_KEY}=${NEW_KEY}`, '--base', fixture.base, '--baseline', BASELINE];
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: fixture.root, env: { ...sanitizedGitEnv(), ...overrides.env }, encoding: 'utf8',
  });
}

test('exact relocation moves one allowance across factory names without config and preserves metadata bytes', () => withRelocation((fixture) => {
  const before = fs.readFileSync(fixture.baselinePath, 'utf8');
  const beforeStat = fs.statSync(fixture.baselinePath);
  const r = relocate(fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /relocated.*447 own-lines/);
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), before.replace(JSON.stringify(OLD_KEY), JSON.stringify(NEW_KEY)));
  assert.notEqual(fs.statSync(fixture.baselinePath).ino, beforeStat.ino, 'publish replaces the file atomically');
}));

test('relocation preserves unrelated canonical anonymous and repeated function identities', () => withRelocation((fixture) => {
  updateBaseline(fixture, (baseline) => {
    baseline.functions['src/unrelated.js::commitConversationDelta><anon>'] = 211;
    baseline.functions['src/unrelated.js::factory><anon>#2'] = 220;
  });
  const before = fs.readFileSync(fixture.baselinePath, 'utf8');
  const r = relocate(fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), before.replace(JSON.stringify(OLD_KEY), JSON.stringify(NEW_KEY)));
}));

function updateBaseline(fixture, change) {
  const value = JSON.parse(fs.readFileSync(fixture.baselinePath, 'utf8'));
  change(value);
  fs.writeFileSync(fixture.baselinePath, JSON.stringify(value));
}

function rejectedUnchanged(fixture, overrides, pattern) {
  const exists = fs.existsSync(fixture.baselinePath);
  const before = exists ? fs.readFileSync(fixture.baselinePath) : null;
  const beforeStat = exists ? fs.lstatSync(fixture.baselinePath) : null;
  const r = relocate(fixture, overrides);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  if (pattern) assert.match(r.stderr, pattern);
  assert.equal(fs.existsSync(fixture.baselinePath), exists);
  if (exists) {
    assert.deepEqual(fs.readFileSync(fixture.baselinePath), before, 'failure leaves baseline bytes unchanged');
    const afterStat = fs.lstatSync(fixture.baselinePath);
    assert.equal(afterStat.ino, beforeStat.ino, 'failure does not replace the baseline');
    assert.equal(afterStat.mode, beforeStat.mode, 'failure does not change baseline mode');
  }
  assert.equal(fs.readdirSync(path.dirname(fixture.baselinePath)).some((name) => name.startsWith('.function-size-relocation-')), false);
}

const relocationFailures = [
  ['missing current old source', (f) => fs.unlinkSync(path.join(f.root, 'src/old.js'))],
  ['missing destination', (f) => fs.unlinkSync(path.join(f.root, 'src/new.js'))],
  ['missing current baseline', (f) => fs.unlinkSync(f.baselinePath)],
  ['old allowance missing', (f) => updateBaseline(f, (b) => { delete b.functions[OLD_KEY]; })],
  ['old allowance grew', (f) => updateBaseline(f, (b) => { b.functions[OLD_KEY] = 448; })],
  ['old allowance shrank', (f) => updateBaseline(f, (b) => { b.functions[OLD_KEY] = 446; })],
  ['destination allowance already exists', (f) => updateBaseline(f, (b) => { b.functions[NEW_KEY] = 447; })],
  ['destination bytes changed at the same metric', (f) => {
    const file = path.join(f.root, 'src/new.js');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('const v0 = 0', 'const x0 = 0'));
  }],
  ['destination grew', (f) => fs.writeFileSync(path.join(f.root, 'src/new.js'), `function newFactory() {\n${fn('request', 448)}}\n`)],
  ['destination shrank', (f) => fs.writeFileSync(path.join(f.root, 'src/new.js'), `function newFactory() {\n${fn('request', 446)}}\n`)],
  ['destination FQN missing', (f) => fs.writeFileSync(path.join(f.root, 'src/new.js'), `function otherFactory() {\n${f.request}}\n`)],
  ['destination FQN ambiguous', (f) => fs.appendFileSync(path.join(f.root, 'src/new.js'), `function newFactory() {\n${f.request}}\n`)],
  ['destination function duplicated under a different FQN', (f) => fs.appendFileSync(path.join(f.root, 'src/new.js'), `function otherFactory() {\n${f.request}}\n`)],
  ['old owner retains original', (f) => fs.writeFileSync(path.join(f.root, 'src/old.js'), f.oldSource)],
  ['old owner retains FQN with changed bytes', (f) => fs.writeFileSync(path.join(f.root, 'src/old.js'), 'function oldFactory() { function request() { return 1; } }\n')],
  ['old owner retains bytes under different FQN', (f) => fs.writeFileSync(path.join(f.root, 'src/old.js'), `function renamedFactory() {\n${f.request}}\n`)],
  ['current baseline executable mode', (f) => fs.chmodSync(f.baselinePath, 0o755)],
  ['current source executable mode changed', (f) => fs.chmodSync(path.join(f.root, 'src/old.js'), 0o755)],
  ['destination executable mode changed', (f) => fs.chmodSync(path.join(f.root, 'src/new.js'), 0o755)],
  ['destination is a directory', (f) => { fs.unlinkSync(path.join(f.root, 'src/new.js')); fs.mkdirSync(path.join(f.root, 'src/new.js')); }],
  ['current source syntax invalid', (f) => fs.writeFileSync(path.join(f.root, 'src/old.js'), 'function {')],
  ['destination syntax invalid', (f) => fs.appendFileSync(path.join(f.root, 'src/new.js'), '\nfunction {')],
  ['invalid UTF-8 destination', (f) => fs.appendFileSync(path.join(f.root, 'src/new.js'), Buffer.from([0xff]))],
  ['current baseline malformed JSON', (f) => fs.writeFileSync(f.baselinePath, '{')],
  ['current baseline wrong version', (f) => updateBaseline(f, (b) => { b.version = 2; })],
  ['current baseline functions array', (f) => updateBaseline(f, (b) => { b.functions = []; })],
  ['current baseline functions null', (f) => updateBaseline(f, (b) => { b.functions = null; })],
  ['current baseline invalid unrelated identity', (f) => updateBaseline(f, (b) => { b.functions.bad = 222; })],
  ['duplicate baseline top-level key', (f) => fs.writeFileSync(f.baselinePath, `{"version":1,"version":1,"functions":{${JSON.stringify(OLD_KEY)}:447}}`)],
  ['duplicate baseline row', (f) => fs.writeFileSync(f.baselinePath, `{"version":1,"functions":{${JSON.stringify(OLD_KEY)}:447,${JSON.stringify(OLD_KEY)}:447}}`)],
  ['duplicate escaped baseline row', (f) => fs.writeFileSync(f.baselinePath, `{"version":1,"functions":{${JSON.stringify(OLD_KEY)}:447,${JSON.stringify(OLD_KEY).replace('src', '\\u0073rc')}:447}}`)],
  ['duplicate baseline metadata member', (f) => fs.writeFileSync(f.baselinePath, `{"version":1,"metadata":{"x":1,"x":2},"functions":{${JSON.stringify(OLD_KEY)}:447}}`)],
];

for (const [label, mutate] of relocationFailures) {
  test(`relocation rejects ${label} without writing`, () => withRelocation((fixture) => {
    mutate(fixture);
    rejectedUnchanged(fixture);
  }));
}

for (const ceiling of ['447', null, true, 0, -1, 200, 447.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`relocation rejects invalid baseline ceiling ${JSON.stringify(ceiling)} without writing`, () => withRelocation((fixture) => {
    updateBaseline(fixture, (baseline) => { baseline.functions['src/unrelated.js::first'] = ceiling; });
    rejectedUnchanged(fixture, {}, /invalid baseline ceiling/);
  }));
}

for (const rel of ['src/old.js', 'src/new.js', BASELINE]) {
  test(`relocation rejects symlink leaf ${rel} without writing`, () => withRelocation((fixture) => {
    const target = path.join(fixture.root, rel);
    fs.renameSync(target, `${target}.real`);
    fs.symlinkSync(path.basename(`${target}.real`), target);
    rejectedUnchanged(fixture, {}, /symlink|regular Git mode/);
  }));
  test(`relocation rejects hardlinked input ${rel} without writing`, () => withRelocation((fixture) => {
    fs.linkSync(path.join(fixture.root, rel), path.join(fixture.root, `${rel}.link`));
    rejectedUnchanged(fixture, {}, /hardlink/);
  }));
}

for (const dir of ['src', 'lint']) {
  test(`relocation rejects symlink component ${dir} without writing`, () => withRelocation((fixture) => {
    fs.renameSync(path.join(fixture.root, dir), path.join(fixture.root, `${dir}-actual`));
    fs.symlinkSync(`${dir}-actual`, path.join(fixture.root, dir), 'dir');
    rejectedUnchanged(fixture, {}, /symlink/);
  }));
}

const pinnedFailures = [
  ['stale pinned ceiling', { beforeCommit: (root) => {
    const file = path.join(root, BASELINE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('447', '448'));
  } }],
  ['missing pinned old allowance', { baseline: { version: 1, functions: {} } }],
  ['existing pinned destination allowance', { baseline: { version: 1, functions: { [OLD_KEY]: 447, [NEW_KEY]: 447 } } }],
  ['invalid pinned baseline row', { baseline: { version: 1, functions: { [OLD_KEY]: '447' } } }],
  ['malformed pinned baseline', { baseline: '{' }],
  ['ambiguous pinned FQN', { beforeCommit: (root) => fs.appendFileSync(path.join(root, 'src/old.js'), `function oldFactory() {\n${fn('request', 447)}}\n`) }],
  ['duplicated pinned bytes under different FQN', { beforeCommit: (root) => fs.appendFileSync(path.join(root, 'src/old.js'), `function otherFactory() {\n${fn('request', 447)}}\n`) }],
  ['missing pinned function', { beforeCommit: (root) => fs.writeFileSync(path.join(root, 'src/old.js'), 'module.exports = {};\n') }],
  ['missing pinned source', { beforeCommit: (root) => fs.unlinkSync(path.join(root, 'src/old.js')) }],
  ['missing pinned baseline', { beforeCommit: (root) => fs.unlinkSync(path.join(root, BASELINE)) }],
  ['executable pinned baseline', { beforeCommit: (root) => fs.chmodSync(path.join(root, BASELINE), 0o755) }],
  ['symlink pinned source', { beforeCommit: (root) => {
    fs.renameSync(path.join(root, 'src/old.js'), path.join(root, 'src/target.js'));
    fs.symlinkSync('target.js', path.join(root, 'src/old.js'));
  } }],
  ['symlink pinned baseline', { beforeCommit: (root) => {
    fs.renameSync(path.join(root, BASELINE), path.join(root, 'lint/target.json'));
    fs.symlinkSync('target.json', path.join(root, BASELINE));
  } }],
];

for (const [label, options] of pinnedFailures) {
  test(`relocation rejects ${label} through Git authority`, () => withRelocation((fixture) => {
    // Repair the current baseline where necessary: rejection must still be grounded in the base.
    if (!fs.existsSync(fixture.baselinePath) || !fs.lstatSync(fixture.baselinePath).isSymbolicLink()) {
      fs.writeFileSync(fixture.baselinePath, JSON.stringify({ version: 1, functions: { [OLD_KEY]: 447 } }));
    }
    rejectedUnchanged(fixture);
  }, options));
}

test('relocation dry-run proves the move without changing baseline bytes or inode', () => withRelocation((fixture) => {
  const before = fs.readFileSync(fixture.baselinePath);
  const inode = fs.statSync(fixture.baselinePath).ino;
  const r = relocate(fixture, { args: ['--relocate-function', `${OLD_KEY}=${NEW_KEY}`, '--base', fixture.base, '--baseline', BASELINE, '--dry-run'] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would relocate.*447 own-lines/);
  assert.deepEqual(fs.readFileSync(fixture.baselinePath), before);
  assert.equal(fs.statSync(fixture.baselinePath).ino, inode);
}));

test('relocation uses the real repo despite ambient Git and config-root routing', () => withRelocation((fixture) => {
  const r = relocate(fixture, { env: {
    GIT_DIR: '/nonexistent/ambient.git', GIT_WORK_TREE: '/nonexistent/worktree', GIT_INDEX_FILE: '/nonexistent/index',
    GIT_OBJECT_DIRECTORY: '/nonexistent/objects', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: '/nonexistent/config-worktree',
    FUNCTION_SIZE_LINT_ROOT: '/nonexistent/lint-root',
  } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(fixture.baselinePath, 'utf8')).functions[NEW_KEY], 447);
}));

const badRelocationArguments = [
  ['unpinned symbolic base', (f) => ['--base', 'HEAD']],
  ['abbreviated base', (f) => ['--base', f.base.slice(0, 12)]],
  ['nonexistent base', () => ['--base', '0'.repeat(40)]],
  ['blob as base', (f) => ['--base', fixtureGit(f.root, 'rev-parse', `${f.base}:src/old.js`)]],
  ['duplicate option', () => ['--base', '0'.repeat(40), '--base', '0'.repeat(40)]],
  ['missing base', () => []],
  ['missing base argument', () => ['--base']],
  ['allow-grow', (f) => ['--base', f.base, '--allow-grow']],
  ['write-baseline', (f) => ['--base', f.base, '--write-baseline']],
  ['report', (f) => ['--base', f.base, '--report']],
  ['config', (f) => ['--base', f.base, '--config', 'lint/function-size.config.json']],
  ['duplicate dry-run', (f) => ['--base', f.base, '--dry-run', '--dry-run']],
  ['untrusted JSON proof option', (f) => ['--base', f.base, '--proof', 'proof.json']],
];

for (const [label, extraArgs] of badRelocationArguments) {
  test(`relocation rejects ${label} arguments unchanged`, () => withRelocation((fixture) => {
    rejectedUnchanged(fixture, { args: ['--relocate-function', `${OLD_KEY}=${NEW_KEY}`, '--baseline', BASELINE, ...extraArgs(fixture)] });
  }));
}

for (const pair of [
  `${OLD_KEY}=${OLD_KEY}`, `${OLD_KEY}=${NEW_KEY}=extra`, OLD_KEY,
  `../outside.js::request=${NEW_KEY}`, `${OLD_KEY}=/outside.js::request`,
  `src/../old.js::request=${NEW_KEY}`, `${OLD_KEY}=src\\new.js::request`,
  `src//old.js::request=${NEW_KEY}`, `${OLD_KEY}=.git/new.js::request`,
  `src/old.js::=${NEW_KEY}`, `${OLD_KEY}=src/new.js::newFactory>>request`,
  `src/old.txt::request=${NEW_KEY}`, `${OLD_KEY}=src/new.js::newFactory>request#1`,
  `src/old.js::oldFactory>request#1=${NEW_KEY}`, `${OLD_KEY}=src/old.js::newFactory>request`,
  `${OLD_KEY}=src/new.js::newFactory>request\n`,
]) {
  test(`relocation rejects malformed, outside, ambiguous or missing identity ${JSON.stringify(pair)}`, () => withRelocation((fixture) => {
    rejectedUnchanged(fixture, { args: ['--relocate-function', pair, '--base', fixture.base, '--baseline', BASELINE] });
  }));
}

for (const baseline of ['../outside.json', '/outside.json', 'lint/../lint/function-size-baseline.json', 'src/new.js']) {
  test(`relocation rejects invalid baseline path ${baseline}`, () => withRelocation((fixture) => {
    rejectedUnchanged(fixture, { args: ['--relocate-function', `${OLD_KEY}=${NEW_KEY}`, '--base', fixture.base, '--baseline', baseline] });
  }));
}

test('relocation preserves exact 464-line function with nested bodies measured at 447 own-lines', () => withRelocation((fixture) => {
  const original = measureSource(fixture.oldSource).find((item) => item.name === 'oldFactory>request');
  assert.equal(original.total, 464);
  assert.equal(original.own, 447);
  const before = fs.readFileSync(fixture.baselinePath, 'utf8');
  const r = relocate(fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), before.replace(JSON.stringify(OLD_KEY), JSON.stringify(NEW_KEY)));
}, { request: `function request() {\n${body(443)}\nfunction child() {\n${body(17)}\n}\n}\n` }));

test('relocation preserves actual shebang, async and Unicode function bytes with the unchanged metric API', () => withRelocation((fixture) => {
  const file = path.join(fixture.root, 'src/new.js');
  fs.writeFileSync(file, `#!/usr/bin/env node\nconst label = "é😀";\n${fs.readFileSync(file, 'utf8')}`);
  const before = fs.readFileSync(fixture.baselinePath, 'utf8');
  const r = relocate(fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), before.replace(JSON.stringify(OLD_KEY), JSON.stringify(NEW_KEY)));
  assert.equal(fs.readFileSync(file, 'utf8').includes(fixture.request), true);
}, {
  request: `async function request() {\n${body(444)}\n  return "é😀";\n}\n`,
  beforeCommit: (root) => {
    const file = path.join(root, 'src/old.js');
    fs.writeFileSync(file, `#!/usr/bin/env node\nconst label = "é😀";\n${fs.readFileSync(file, 'utf8')}`);
  },
}));

test('relocation associates unchanged canonical preorder despite unselected identical same-line functions', () => withRelocation((fixture) => {
  fs.appendFileSync(path.join(fixture.root, 'src/new.js'), '\nconst siblings = [() => 1, () => 1];\n');
  const r = relocate(fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(fixture.baselinePath, 'utf8')).functions[NEW_KEY], 447);
}, { beforeCommit: (root) => fs.appendFileSync(path.join(root, 'src/old.js'), '\nconst siblings = [() => 1, () => 1];\n') }));

test('relocation source offsets follow the canonical script-to-module parser fallback', () => withRelocation((fixture) => {
  fs.appendFileSync(path.join(fixture.root, 'src/new.js'), '\nexport { newFactory };\n');
  const r = relocate(fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(fixture.baselinePath, 'utf8')).functions[NEW_KEY], 447);
}, { beforeCommit: (root) => fs.appendFileSync(path.join(root, 'src/old.js'), '\nexport { oldFactory };\n') }));

const associationFailures = [
  ['missing record', (rows) => rows.slice(1)],
  ['extra record', (rows) => [...rows, rows[0]]],
  ['reordered records', (rows) => [...rows].reverse()],
  ['changed line', (rows) => rows.map((row, i) => i === 0 ? { ...row, line: row.line + 1 } : row)],
  ['changed total span', (rows) => rows.map((row, i) => i === 1 ? { ...row, total: row.total - 1 } : row)],
  ['missing wrapper before association', (rows) => rows.filter((row) => !row.wrapper)],
];

for (const [label, distort] of associationFailures) {
  test(`relocation rejects canonical source association ${label} before writing`, () => withRelocation((fixture) => {
    const { relocateFunction } = require('../tools/function-size-relocation');
    const before = fs.readFileSync(fixture.baselinePath);
    const inode = fs.statSync(fixture.baselinePath).ino;
    const alteredMetric = (source) => distort(measureSource(source));
    assert.throws(() => relocateFunction(['--relocate-function', `${OLD_KEY}=${NEW_KEY}`, '--base', fixture.base, '--baseline', BASELINE], { measureSource: alteredMetric, limit: 200 }), /canonical function association/);
    assert.deepEqual(fs.readFileSync(fixture.baselinePath), before);
    assert.equal(fs.statSync(fixture.baselinePath).ino, inode);
    assert.equal(fs.readdirSync(path.dirname(fixture.baselinePath)).some((name) => name.startsWith('.function-size-relocation-')), false);
  }, { beforeCommit: (root) => {
    const file = path.join(root, 'src/old.js');
    fs.writeFileSync(file, `function a4Section(S) {\n${fs.readFileSync(file, 'utf8')}}\n`);
  } }));
}

test('relocation revalidates every input after temporary write and leaves original baseline intact on races', () => {
  const { relocateFunction } = require('../tools/function-size-relocation');
  for (const rel of [BASELINE, 'src/old.js', 'src/new.js']) {
    withRelocation((fixture) => {
      const before = fs.readFileSync(fixture.baselinePath);
      const inode = fs.statSync(fixture.baselinePath).ino;
      const originalWrite = fs.writeFileSync;
      const originalOpen = fs.openSync;
      let temporaryFd;
      let changed = false;
      fs.openSync = (file, ...args) => {
        const fd = originalOpen(file, ...args);
        if (typeof file === 'string' && path.basename(file).startsWith('.function-size-relocation-')) temporaryFd = fd;
        return fd;
      };
      fs.writeFileSync = (file, ...args) => {
        const result = originalWrite(file, ...args);
        if (file === temporaryFd && !changed) {
          changed = true;
          originalWrite(path.join(fixture.root, rel), 'concurrent writer\n');
        }
        return result;
      };
      try {
        assert.throws(() => relocateFunction(['--relocate-function', `${OLD_KEY}=${NEW_KEY}`, '--base', fixture.base, '--baseline', BASELINE], { measureSource, limit: 200 }), /input changed/);
      } finally { fs.writeFileSync = originalWrite; fs.openSync = originalOpen; }
      assert.equal(changed, true, 'race was injected after temporary write');
      assert.equal(fs.statSync(fixture.baselinePath).ino, inode);
      assert.deepEqual(fs.readFileSync(fixture.baselinePath), rel === BASELINE ? Buffer.from('concurrent writer\n') : before);
      assert.equal(fs.readdirSync(path.dirname(fixture.baselinePath)).some((name) => name.startsWith('.function-size-relocation-')), false);
    });
  }
});

test('relocation leaves baseline unchanged and cleans temporary file when atomic rename fails', () => withRelocation((fixture) => {
  const { relocateFunction } = require('../tools/function-size-relocation');
  const before = fs.readFileSync(fixture.baselinePath);
  const inode = fs.statSync(fixture.baselinePath).ino;
  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('injected publication failure'); };
  try {
    assert.throws(() => relocateFunction(['--relocate-function', `${OLD_KEY}=${NEW_KEY}`, '--base', fixture.base, '--baseline', BASELINE], { measureSource, limit: 200 }), /injected publication failure/);
  } finally { fs.renameSync = originalRename; }
  assert.deepEqual(fs.readFileSync(fixture.baselinePath), before);
  assert.equal(fs.statSync(fixture.baselinePath).ino, inode);
  assert.equal(fs.readdirSync(path.dirname(fixture.baselinePath)).some((name) => name.startsWith('.function-size-relocation-')), false);
}));

for (const object of ['source', 'baseline', 'commit']) {
  test(`relocation rejects tampered pinned ${object} object by its real Git hash`, () => withRelocation((fixture) => {
    const type = object === 'commit' ? 'commit' : 'blob';
    const oid = object === 'commit' ? fixture.base : fixtureGit(fixture.root, 'rev-parse', `${fixture.base}:${object === 'source' ? 'src/old.js' : BASELINE}`);
    const payload = Buffer.from(object === 'commit' ? `${fixtureGit(fixture.root, 'cat-file', 'commit', oid)}\n\ntampered\n` : 'tampered blob\n');
    const loose = path.join(fixture.root, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    fs.chmodSync(loose, 0o600);
    fs.writeFileSync(loose, zlib.deflateSync(Buffer.concat([Buffer.from(`${type} ${payload.length}\0`), payload])));
    rejectedUnchanged(fixture, {}, /hash mismatch/);
  }));
}
