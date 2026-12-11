'use strict';

// tools/split-file/emit-cjs.js turns a (source, Model, Plan) triple into the emitted tree, and the emitted
// tree must behave exactly like the single file it replaced. Every case runs in a temp directory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const { emitCjs, runApply, sha256, slugFor } = require('../tools/split-file/emit-cjs');
const { runVerify, verifyTree } = require('../tools/split-file/verify');
const { countLines } = require('../tools/split-file/rewrite-ops');
const scaffold = require('./fixtures/split-file/roundtrip/run-fixture');

const REPO = path.resolve(__dirname, '..');
// The CTM project's directory, DERIVED from the tree: the OSS export moves packages/ctm/ to
// packages/ctm/, so neither the entry path nor the emitted state path below may be written down.
const { projectDirs } = require('../tools/lib-repo-layout');
const CTM_DIR = projectDirs(REPO).ctm;
const FIXTURE_DIR = path.join(REPO, 'tests', 'fixtures', 'split-file', 'roundtrip');
const RUN_FIXTURE = path.join(FIXTURE_DIR, 'run-fixture.js');
const CAP = 1500;
// The analyzer + planner: the real Model/Plan producers. Their presence switches on the two cases
// below, which is how the same round-trip and the same emit get proved against both model shapes.
const SIBLING_READY = ['tools/split-file/analyze.js', 'tools/split-file/plan.js']
  .every((relative) => fs.existsSync(path.join(REPO, relative)));

// Hand-written Plan inputs: which functions live in which part, and which names are shared state.
// `ranges` are derived from the Model the same way a planner would derive them (line ranges only).
const SPECS = {
  'mutable-let.js': {
    parts: [{ id: '01-lib', alias: 'lib', names: ['bump', 'observe'] }],
    state: { mutable: ['counter'], pure: ['LABEL'] },
  },
  'forward-call.js': {
    parts: [
      { id: '01-record', alias: 'recorder', names: ['record'] },
      { id: '02-late', alias: 'lateApi', names: ['late', 'run'] },
    ],
    state: { mutable: ['log'], bound: ['lateResult'] },
  },
  'destructured-require.js': {
    parts: [{ id: '01-runtime', alias: 'runtimeApi', names: ['describe', 'runtime', 'run'] }],
    state: { mutable: ['platform', 'arch'], pure: ['join', 'basename'] },
  },
  'shorthand-export.js': {
    parts: [{ id: '01-counter', alias: 'counter', names: ['increment', 'reset', 'snapshot', 'run'] }],
    state: { mutable: ['count'] },
  },
  'dirname-and-main.js': {
    parts: [{ id: '01-dir', alias: 'dirApi', names: ['here', 'isMain', 'run'] }],
    state: { pure: ['path'] },
  },
  'pure-const-dup.js': {
    parts: [{ id: '01-tag', alias: 'tagApi', names: ['tag', 'untag', 'fileOf', 'run'] }],
    state: { mutable: ['seen'], pure: ['PREFIX', 'VERSION', 'path'] },
  },
  'cycle.js': {
    parts: [
      { id: '01-even', alias: 'evenApi', names: ['even'] },
      { id: '02-odd', alias: 'oddApi', names: ['odd', 'run'] },
    ],
    state: { mutable: ['steps'] },
  },
  'let-no-init.js': {
    parts: [{ id: '01-holder', alias: 'holderApi', names: ['setHolder', 'getHolder', 'run'] }],
    state: { mutable: ['holder'] },
  },
  'seam-shorthand.js': {
    parts: [{ id: '01-seam', alias: 'seamApi', names: ['describeSeam', 'run'] }],
    state: { pure: ['path'] },
  },
};

const FIXTURES = Object.keys(SPECS);

function tempRoot(t, prefix = 'split-emit-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeTree(root, files) {
  for (const [relative, text] of files) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  }
}

function runFixture(entryAbsolute) {
  return execFileSync(process.execPath, [RUN_FIXTURE, entryAbsolute], { encoding: 'utf8' });
}

function planPathFor(fixtureName) {
  return `lint/split-plans/${fixtureName.replace(/\.js$/, '')}.json`;
}

// Copy the fixture to <root>/app/<name>, capture the unsplit behaviour, split it in place, capture again.
function roundTrip(t, fixtureName, options = {}) {
  const source = fs.readFileSync(path.join(FIXTURE_DIR, fixtureName), 'utf8');
  const root = tempRoot(t);
  const entryRel = `app/${fixtureName}`;
  const entryAbsolute = path.join(root, entryRel);
  fs.mkdirSync(path.dirname(entryAbsolute), { recursive: true });
  fs.writeFileSync(entryAbsolute, source);

  const before = runFixture(entryAbsolute);
  const model = scaffold.analyzeFixture(source);
  const plan = scaffold.planFromSpec({
    source,
    entry: entryRel,
    layoutDir: `app/${fixtureName.replace(/\.js$/, '')}`,
    cap: CAP,
    ...SPECS[fixtureName],
  });
  const planPath = planPathFor(fixtureName);
  const emitted = options.emit
    ? options.emit({ source, model, plan, planPath })
    : emitCjs({ source, model, plan, planPath });
  writeTree(root, emitted.files);
  const after = runFixture(entryAbsolute);
  return { root, source, model, plan, planPath, before, after, ...emitted };
}

test('reloading a split entry resets its own state and preserves external dependency cache', (t) => {
  const root = tempRoot(t, 'split-reload-');
  const entry = 'app/reload.js';
  const source = [
    "'use strict';",
    "const dependency = require('./dependency');",
    'dependency.loads += 1;',
    'let counter = 0;',
    'function next() { return ++counter; }',
    'function sharedDependency() { return dependency; }',
    'module.exports = { next, sharedDependency };',
    '',
  ].join('\n');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const model = analyze(source, { entry, kind: 'cjs' });
  const plan = makePlan(model, { entry, layoutDir: 'app/reload', cap: CAP, target: 1000,
    sourceSha256: sha256(source) });
  const emitted = emitCjs({ source, model, plan, planPath: 'lint/split-plans/app-reload.json' });
  writeTree(root, new Map([...emitted.files, ['app/dependency.js', 'module.exports = { loads: 0 };\n']]));
  t.after(() => {
    for (const file of Object.keys(require.cache)) if (file.startsWith(`${root}${path.sep}`)) delete require.cache[file];
  });
  const absolute = path.join(root, entry);
  const first = scaffold.loadNativeModule(absolute);
  assert.equal(first.next(), 1);
  assert.equal(first.next(), 2);
  assert.equal(scaffold.loadNativeModule(absolute), first, 'ordinary repeat require keeps the same instance');
  const dependency = first.sharedDependency();
  assert.equal(dependency.loads, 1);
  const dependencyId = scaffold.resolveNativeModule(path.join(root, 'app/dependency.js'));
  const dependencyModule = require.cache[dependencyId];

  delete require.cache[scaffold.resolveNativeModule(absolute)];
  const reloaded = scaffold.loadNativeModule(absolute);
  assert.equal(typeof reloaded.next, 'function', 'an explicit entry reload must still export the API');
  assert.notEqual(reloaded, first);
  assert.equal(reloaded.next(), 1, 'the new instance has freshly initialized state');
  assert.equal(first.next(), 3, 'existing consumers retain their original instance');
  assert.equal(reloaded.sharedDependency(), dependency);
  assert.equal(require.cache[dependencyId], dependencyModule, 'external dependencies are never purged');
  assert.equal(dependency.loads, 2, 'entry initialization runs once on explicit reload');
});

// The reload evicts EXACTLY the files the plan owns -- never a sibling split, never an
// unrelated cache entry -- and a loader with neither require.cache nor require.resolve (the fake VM
// require) keeps its previous single-load behaviour instead of throwing or loading a file twice.
test("an entry reload evicts only this plan's generated files, and a fake loader keeps one load", (t) => {
  const vm = require('node:vm');
  const root = tempRoot(t, 'split-reload-scope-');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const sourceOf = (name) => [
    "'use strict';",
    'let counter = 0;',
    'function next() { return ++counter; }',
    `module.exports = { next, name: '${name}' };`,
    '',
  ].join('\n');
  const split = (entry, layoutDir) => {
    const source = sourceOf(entry);
    const model = analyze(source, { entry, kind: 'cjs' });
    const planned = makePlan(model, { entry, layoutDir, cap: CAP, target: 1000, sourceSha256: sha256(source) });
    return emitCjs({ source, model, plan: planned, planPath: `lint/split-plans/${layoutDir.replace(/\//g, '-')}.json` });
  };
  const mine = split('app/one.js', 'app/one');
  const sibling = split('app/two.js', 'app/two');
  writeTree(root, mine.files);
  writeTree(root, sibling.files);
  t.after(() => {
    for (const file of Object.keys(require.cache)) if (file.startsWith(`${root}${path.sep}`)) delete require.cache[file];
  });

  const mineEntry = path.join(root, 'app/one.js');
  const siblingEntry = path.join(root, 'app/two.js');
  const mineFirst = scaffold.loadNativeModule(mineEntry);
  const siblingFirst = scaffold.loadNativeModule(siblingEntry);
  assert.equal(mineFirst.next(), 1);
  assert.equal(siblingFirst.next(), 1);
  const siblingStateId = scaffold.resolveNativeModule(path.join(root, 'app/two/state.js'));
  const siblingState = require.cache[siblingStateId];

  delete require.cache[scaffold.resolveNativeModule(mineEntry)];
  const mineReloaded = scaffold.loadNativeModule(mineEntry);
  assert.equal(mineReloaded.next(), 1, 'the reloaded entry re-initializes its own state');
  assert.notEqual(mineReloaded, mineFirst);
  assert.equal(mineFirst.next(), 2, 'the old instance keeps its own state object');
  assert.equal(scaffold.loadNativeModule(siblingEntry), siblingFirst, 'a sibling split keeps its instance across the reload');
  assert.equal(siblingFirst.next(), 2, 'the sibling split keeps its own state');
  assert.equal(require.cache[siblingStateId], siblingState, "a sibling split's generated files are never evicted");

 // The same entry through a loader with no require.cache/require.resolve loads each file exactly once.
  const files = new Map(mine.files);
  const loaded = [];
  const cache = new Map();
  const load = (relative) => {
    const id = relative.endsWith('.js') ? relative : `${relative}.js`;
    if (cache.has(id)) return cache.get(id).exports;
    assert.ok(files.has(id), id);
    loaded.push(id);
    const module = { exports: {} };
    cache.set(id, module);
    const body = new vm.Script(`(function(require, module, exports, __filename, __dirname) {\n${files.get(id)}\n})`, { filename: id }).runInNewContext();
    body((specifier) => load(path.posix.normalize(path.posix.join(path.posix.dirname(id), specifier))),
      module, module.exports, id, path.posix.dirname(id));
    return module.exports;
  };
  const fakeFirst = load('app/one.js');
  assert.equal(fakeFirst.next(), 1);
  assert.equal(load('app/one.js'), fakeFirst, 'a loader without a require cache API returns the same instance');
  assert.equal(fakeFirst.next(), 2, "a cache-less loader's instance keeps its own state");
  assert.deepEqual([...new Set(loaded)].sort(), [...mine.files.keys()].sort(),
    'every generated file loads exactly once through a cache-less loader');
});

test('every round-trip fixture behaves identically before and after the split', (t) => {
  for (const fixtureName of FIXTURES) {
    const result = roundTrip(t, fixtureName);
    assert.deepEqual(JSON.parse(result.after), JSON.parse(result.before), `${fixtureName}: observable behaviour changed`);
  }
});

test('the split entry is a loader and every statement moved out of it', (t) => {
  const result = roundTrip(t, 'mutable-let.js');
  assert.match(result.entry, /^\/\/ Split entry loader for app\/mutable-let\.js/m);
  assert.match(result.entry, /^const S = require\('\.\/mutable-let\/state'\);$/m);
  assert.match(result.entry, /^S\.__module = module; S\.__require = require; S\.__dirname = __dirname; S\.__filename = __filename;$/m);
  assert.match(result.entry, /^require\('\.\/mutable-let\/parts\/01-lib'\);$/m);
  assert.match(result.entry, /^require\('\.\/mutable-let\/init\/01'\);$/m);
  assert.doesNotMatch(result.entry, /function bump/);
});

test('state.js is the generated state-module shape', (t) => {
  const result = roundTrip(t, 'mutable-let.js');
  const state = result.files.get('app/mutable-let/state.js');
  assert.match(state, /^\/\/ Generated by tools\/split-file\.js apply/);
  assert.match(state, /^'use strict';$/m);
  assert.match(state, /^module\.exports = Object\.create\(null\);$/m);
  assert.equal(countLines(state), 6);
});

// Isolation: the generated files are exported, so their header cites the rule by name and the public
// contributor page that explains it -- never a private design path or internal section and decision
// numbers. One header line still replaces one header line, so no emitted statement moves.
test('a generated header cites the rule and its public page, never a private design', (t) => {
  const result = roundTrip(t, 'mutable-let.js');
  const state = result.files.get('app/mutable-let/state.js');
  assert.ok(state.includes('// Design: file-size cap (docs/contributing/split-files.md).\n'), state.slice(0, 400));
  assert.ok(result.entry.includes('// Design: file-size cap (docs/contributing/split-files.md).\n'), result.entry.slice(0, 400));
  assert.doesNotMatch(state, /^\/\/ Design: .*(?:§|\b[A-Z]{1,2}-\d)/m);
  assert.doesNotMatch(result.entry, /^\/\/ Design: .*(?:§|\b[A-Z]{1,2}-\d)/m);
  assert.equal(countLines(state), 6, 'the state shape is the 4-line header + 2 statements, before and after');
});

test('isolation: every generated file of every manifest is already rewritable by the header tool', () => {
  const { run } = require('../tools/split-file/rewrite-generated-headers.js');
  const result = run(['--check'], { cwd: REPO });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.ok(result.results.length > 0, 'the manifests must name generated files to check');
});

test('header migration checks canonical browser v2 framing and descriptors without rewriting v1 headers', t => {
  const root = tempRoot(t, 'browser-header-v2-');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan } = require('../tools/split-file/plan');
  const { emitBrowserBatch, bindPlanCompanions } = require('../tools/split-file/browser-delivery');
  const { sha256 } = require('../tools/split-file/emit-cjs');
  const { generatedRows, migrateRow } = require('../tools/split-file/rewrite-generated-headers');
  for (const dual of [false, true]) {
    const entry = `public/js/fixture-${dual}.js`;
    const source = dual ? '(function () { const MR = {}; window.MR = MR; if (typeof module !== "undefined") module.exports = MR; })();\n'
      : '(function () { window.WE = {}; })();\n';
    const model = analyze(source, { entry, kind: 'browser-iife' });
    const planned = plan(model, { entry, target: 1000, sourceSha256: sha256(source) });
    const planPath = require('../tools/logical-source').planPathFor(entry);
    const html = `<script src="js/fixture-${dual}.js"></script>`;
    const companions = new Map([['public/index.html', { text: html, sha256: sha256(html), mode: 0o644 }]]);
    bindPlanCompanions(planned, companions);
    const result = emitBrowserBatch({ families: [{ source, model, plan: planned, planPath }], companions, root });
    for (const [file, text] of result.files) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); }
    fs.mkdirSync(path.dirname(path.join(root, planPath)), { recursive: true });
    fs.writeFileSync(path.join(root, planPath), JSON.stringify(planned));
    const rows = generatedRows(result.manifests.get(entry));
    assert.deepEqual(rows.map(row => row.relPath), [result.manifests.get(entry).state, entry]);
    for (const row of rows) assert.equal(migrateRow(root, row, { check: true }).verdict, 'OK');
    const before = fs.readFileSync(path.join(root, entry), 'utf8');
    fs.appendFileSync(path.join(root, entry), 'globalThis.injected = true;\n');
    assert.equal(migrateRow(root, rows[1], { check: false }).verdict, 'FULL-TEXT-DIFF');
    fs.writeFileSync(path.join(root, entry), before);
    fs.appendFileSync(path.join(root, rows[0].relPath), 'globalThis.injected = true;\n');
    assert.equal(migrateRow(root, rows[0], { check: false }).verdict, 'INVALID-V2');
  }
});

test('a mutable let moves to the state object and every ref is rewritten', (t) => {
  const result = roundTrip(t, 'mutable-let.js');
  const part = result.files.get('app/mutable-let/parts/01-lib.js');
  const init = result.files.get('app/mutable-let/init/01.js');
  assert.match(part, /S\.counter = S\.counter \+ step;/);
  assert.match(part, /return \{ counter: S\.counter, label: LABEL \};/);
  assert.match(part, /^const LABEL = 'mutable-let';$/m, 'the pure const is duplicated into the part');
  assert.match(init, /^S\.counter = 0;$/m, 'the declaration is rewritten onto the state object');
  assert.doesNotMatch(init, /const LABEL/, 'the pure const is removed from the init sequence');
  assert.match(init, /^S\.__module\.exports = \{ bump: lib\.bump, observe: lib\.observe \};$/m, 'shorthand alias plus the exports rewrite');
  assert.match(part, /^exports\.bump = bump;$/m);
  assert.match(part, /^exports\.observe = observe;$/m);
  assert.doesNotMatch(part, /module\.exports\s*=/, 'a part never assigns module.exports');
});

test('a `let x;` declaration is rewritten to an explicit undefined binding', (t) => {
  const result = roundTrip(t, 'let-no-init.js');
  assert.match(result.files.get('app/let-no-init/init/01.js'), /^S\.holder = undefined;$/m);
});

test('destructuring becomes the __split_t block form', (t) => {
  const result = roundTrip(t, 'destructured-require.js');
  const init = result.files.get('app/destructured-require/init/01.js');
  assert.match(init, /^\{ const __split_t = process; S\.platform = __split_t\.platform; S\.arch = __split_t\.arch; \}$/m);
  assert.match(result.files.get('app/destructured-require/parts/01-runtime.js'), /^const \{ join, basename \} = require\('node:path'\);$/m);
});

test('cross-part calls are aliased in both directions and same-part refs stay bare', (t) => {
  const result = roundTrip(t, 'forward-call.js');
  const first = result.files.get('app/forward-call/parts/01-record.js');
  const second = result.files.get('app/forward-call/parts/02-late.js');
  const init = result.files.get('app/forward-call/init/01.js');
  assert.match(first, /^const S = require\('\.\.\/state'\);$/m);
  assert.match(second, /^const recorder = require\('\.\/01-record'\);$/m);
  assert.match(init, /^const lateApi = require\('\.\.\/parts\/02-late'\);$/m);
  assert.doesNotMatch(init, /recorder = require/, 'an alias is required only by a file that uses it');
  assert.match(init, /^S\.lateResult = lateApi\.late\(\);$/m, 'a forward call from an init file');
  assert.match(second, /recorder\.record\('run'\);/, 'cross-part call is aliased');
  assert.match(second, /^exports\.run = run;$/m);
});

test('__dirname and require.main are rewritten and literal requires are rebased', (t) => {
  const result = roundTrip(t, 'dirname-and-main.js');
  const part = result.files.get('app/dirname-and-main/parts/01-dir.js');
  assert.match(part, /return path\.basename\(S\.__dirname\);/);
  assert.match(part, /return S\.__require\.main === S\.__module;/);
  const rebased = emitCjs({
    source: "const helper = require('./lib/helper');\nfunction read() { return require('./lib/helper'); }\n",
    model: scaffold.analyzeFixture("const helper = require('./lib/helper');\nfunction read() { return require('./lib/helper'); }\n"),
    plan: {
      version: 1,
      entry: 'app/rebased.js',
      kind: 'cjs',
      cap: CAP,
      layout: { dir: 'app/rebased', state: 'state.js', parts: 'parts', init: 'init' },
      parts: [{ id: '01-read', alias: 'readApi', names: ['read'], ranges: [[2, 2]] }],
      init: [{ id: '01', ranges: [[1, 1]] }],
      state: { mutable: [], bound: ['helper'], pure: [] },
      refusals: [],
    },
    planPath: 'lint/split-plans/rebased.json',
  });
  assert.match(rebased.files.get('app/rebased/parts/01-read.js'), /require\('\.\.\/\.\.\/tools\/lib\/helper'\)/, 'specifier rebased from the entry dir');
});

test('pure consts stay out of the init sequence and are duplicated per part', (t) => {
  const result = roundTrip(t, 'pure-const-dup.js');
  const part = result.files.get('app/pure-const-dup/parts/01-tag.js');
  const init = result.files.get('app/pure-const-dup/init/01.js');
  for (const line of ["const PREFIX = 'pure-const-dup';", 'const VERSION = 3;', "const path = require('node:path');"]) {
    assert.ok(part.includes(`${line}\n`), `part header is missing ${line}`);
    assert.ok(!init.includes(line), `init file still holds ${line}`);
  }
  assert.match(part, /^exports\.tag = tag;$/m);
});

test('the manifest has the documented shape and lists every emitted file in load order', (t) => {
  const result = roundTrip(t, 'cycle.js');
  const manifest = result.manifest;
  assert.equal(manifest.version, 1);
  assert.equal(manifest.entry, 'app/cycle.js');
  assert.equal(manifest.kind, 'cjs');
  assert.equal(manifest.state, 'app/cycle/state.js');
  assert.deepEqual(manifest.files, [...result.files.keys()]);
  assert.equal(manifest.names.even, 'app/cycle/parts/01-even.js');
  assert.equal(manifest.names.run, 'app/cycle/parts/02-odd.js');
  assert.deepEqual(manifest.splices.map((splice) => splice.name), ['even', 'odd', 'run']);
  assert.equal(manifest.splices[0].file, 'app/cycle/parts/01-even.js');
 // The anchor is the statement's TILING start line — where the region that moved out of the entry began
 // (`let steps = [];` ends on line 6) — so tools/logical-source.js can splice the body back at a boundary
 // rather than mid-comment. `even` itself is declared on line 8; blank line 7 belongs to its region.
  assert.equal(manifest.splices[0].originalLine, 6);
});

test('emitting twice is byte-identical', (t) => {
  const first = roundTrip(t, 'cycle.js');
  const second = emitCjs({ source: first.source, model: first.model, plan: first.plan, planPath: first.planPath });
  assert.deepEqual([...second.files.keys()], [...first.files.keys()]);
  for (const [relative, text] of first.files) assert.equal(second.files.get(relative), text, `${relative} is not deterministic`);
});

test('every emitted file is at or under the cap, and over-cap is refused', (t) => {
  for (const fixtureName of FIXTURES) {
    const result = roundTrip(t, fixtureName);
    for (const [relative, text] of result.files) {
      assert.ok(countLines(text) <= CAP, `${relative} is ${countLines(text)} lines`);
    }
  }
  assert.throws(
    () => {
      const source = fs.readFileSync(path.join(FIXTURE_DIR, 'mutable-let.js'), 'utf8');
      const model = scaffold.analyzeFixture(source);
      const plan = scaffold.planFromSpec({
        source, entry: 'app/mutable-let.js', layoutDir: 'app/mutable-let', cap: 2, ...SPECS['mutable-let.js'],
      });
      emitCjs({ source, model, plan, planPath: 'lint/split-plans/x.json' });
    },
    (error) => error.code === 'emitted-over-cap' && /plan\.cap 2/.test(error.message),
  );
});

test('constructs the rewrite rules refuse are refused, never guessed', () => {
  const source = "const { a = 1 } = require('./thing');\nfunction run() { return a; }\n";
  const model = scaffold.analyzeFixture(source);
  const plan = {
    version: 1,
    entry: 'app/refuse.js',
    kind: 'cjs',
    cap: CAP,
    layout: { dir: 'app/refuse', state: 'state.js', parts: 'parts', init: 'init' },
    parts: [{ id: '01-run', alias: 'runApi', names: ['run'], ranges: [[2, 2]] }],
    init: [{ id: '01', ranges: [[1, 1]] }],
    state: { mutable: ['a'], pure: [], bound: [] },
    refusals: [],
  };
  assert.throws(
    () => emitCjs({ source, model, plan, planPath: 'lint/split-plans/refuse.json' }),
    (error) => error.code === 'unsupported-destructuring' && /line 1/.test(error.message),
  );
});

test('apply --dry-run writes the tree plus lint/split-manifests/<slug>.json under DIR', (t) => {
  const source = fs.readFileSync(path.join(FIXTURE_DIR, 'cycle.js'), 'utf8');
  const root = tempRoot(t, 'split-apply-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'app', 'cycle.js'), source);
  const model = scaffold.analyzeFixture(source);
  const plan = scaffold.planFromSpec({
    source, entry: 'app/cycle.js', layoutDir: 'app/cycle', cap: CAP, ...SPECS['cycle.js'],
  });
  const planPath = path.join(root, 'plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const dryRun = path.join(root, 'dry');

  const result = runApply(['--plan', planPath, '--dry-run', dryRun], { model, cwd: repo });
  assert.equal(result.code, 0);
  assert.ok(fs.existsSync(path.join(dryRun, 'app', 'cycle.js')));
  assert.ok(fs.existsSync(path.join(dryRun, 'app', 'cycle', 'parts', '01-even.js')));
  const manifestPath = path.join(dryRun, 'lint', 'split-manifests', 'app-cycle.js.json');
  assert.ok(fs.existsSync(manifestPath), 'manifest written under lint/split-manifests/<slug>.json');
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).entry, 'app/cycle.js');

 // The split tree really runs.
  assert.equal(
    execFileSync(process.execPath, [RUN_FIXTURE, path.join(dryRun, 'app', 'cycle.js')], { encoding: 'utf8' }),
    execFileSync(process.execPath, [RUN_FIXTURE, path.join(repo, 'app', 'cycle.js')], { encoding: 'utf8' }),
  );
});

test('apply refuses a plan whose sourceSha256 does not match the file', (t) => {
  const source = fs.readFileSync(path.join(FIXTURE_DIR, 'cycle.js'), 'utf8');
  const root = tempRoot(t, 'split-apply-bad-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'app', 'cycle.js'), `${source}\n// drifted\n`);
  const model = scaffold.analyzeFixture(source);
  const plan = scaffold.planFromSpec({
    source, entry: 'app/cycle.js', layoutDir: 'app/cycle', cap: CAP, ...SPECS['cycle.js'],
  });
  const planPath = path.join(root, 'plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  assert.throws(
    () => runApply(['--plan', planPath, '--dry-run', path.join(root, 'dry')], { model, cwd: repo }),
    (error) => error.code === 'source-sha-mismatch',
  );
  assert.equal(sha256(source), plan.sourceSha256);
});

test('apply --dry-run refuses a non-empty DIR', (t) => {
  const source = fs.readFileSync(path.join(FIXTURE_DIR, 'cycle.js'), 'utf8');
  const root = tempRoot(t, 'split-apply-dirty-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'app', 'cycle.js'), source);
  const model = scaffold.analyzeFixture(source);
  const plan = scaffold.planFromSpec({
    source, entry: 'app/cycle.js', layoutDir: 'app/cycle', cap: CAP, ...SPECS['cycle.js'],
  });
  const planPath = path.join(root, 'plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const dryRun = path.join(root, 'dry');
  fs.mkdirSync(dryRun, { recursive: true });
  fs.writeFileSync(path.join(dryRun, 'occupied.txt'), 'x');
  assert.throws(
    () => runApply(['--plan', planPath, '--dry-run', dryRun], { model, cwd: repo }),
    (error) => error.code === 'dry-run-dir-not-empty',
  );
});

// The real target is packages/ctm/server.js with the real planner's plan. The analyzer and planner are
// tools/split-file/analyze.js + tools/split-file/plan.js; this case runs itself once they land.

test('every round-trip fixture also holds through the real analyze + plan', {
  skip: SIBLING_READY ? false : 'tools/split-file/analyze.js + plan.js are not present yet',
}, (t) => {
 // The hand-written Model/Plan above pin the rewrite rules; this case proves the same emit survives the
 // REAL analyzer and planner, whose statement regions tile the file and whose moduleRef spans only the
 // `require` identifier. A fixture that emits but does not run is the failure this catches.
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  for (const fixtureName of FIXTURES) {
    const source = fs.readFileSync(path.join(FIXTURE_DIR, fixtureName), 'utf8');
    const root = tempRoot(t, `split-sibling-${fixtureName.replace(/\.js$/, '')}-`);
    const entryRel = `app/${fixtureName}`;
    const entryAbsolute = path.join(root, entryRel);
    fs.mkdirSync(path.dirname(entryAbsolute), { recursive: true });
    fs.writeFileSync(entryAbsolute, source);

    const before = runFixture(entryAbsolute);
    const model = analyze(source, { kind: 'cjs' });
    const plan = makePlan(model, {
      entry: entryRel,
      target: 40,
      cap: CAP,
      layoutDir: `app/${fixtureName.replace(/\.js$/, '')}`,
      sourceSha256: scaffold.sha256(source),
    });
    assert.equal(plan.refusals.length, 0, `${fixtureName}: the planner refused the fixture (${JSON.stringify(plan.refusals)})`);
    writeTree(root, emitCjs({ source, model, plan, planPath: planPathFor(fixtureName) }).files);
    assert.deepEqual(JSON.parse(runFixture(entryAbsolute)), JSON.parse(before), `${fixtureName}: behaviour changed through the real planner`);
  }
});

// This case plans a REAL large CommonJS file, but not today's drifting reassembly. The entry on disk is
// the split loader, and `readLogicalSource`'s pre-split view now carries hand-written post-split functions
// whose parameter is named `S` (`applySmallProfileBudgets`, `bootAnnounceInterruptedInhibitors`). A
// parameter named `S` re-plans to a `state-namespace-shadowed` refusal -- an intended guard,
// pinned for a local AND a parameter in tests/split-file-analyze.test.js -- so re-planning the reassembly
// can never be green. Pin the input to the source the checked-in plan was generated from instead: its
// `lint/split-plans/<slug>.json#sourceSha256` is the digest of the last pre-split `server.js`, so find the
// revision whose blob hashes to it and plan THAT. A regenerated plan moves the pin, and this case then
// fails loudly instead of silently planning a different file.
function pinnedEntrySource(entry, sourceSha256) {
  const revisions = execFileSync('git', ['log', '--format=%H', '--', entry], { cwd: REPO, encoding: 'utf8' })
    .trim().split('\n').filter(Boolean);
  for (const revision of revisions) {
    const text = execFileSync('git', ['show', `${revision}:${entry}`], { cwd: REPO, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (sha256(text) === sourceSha256) return text;
  }
  throw new Error(`${entry}: no revision in history hashes to the checked-in plan's sourceSha256 ${sourceSha256}`);
}

test('apply --dry-run on packages/ctm/server.js with the real plan', {
  skip: SIBLING_READY ? false : 'tools/split-file/analyze.js + plan.js are not present yet',
}, (t) => {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const entry = path.posix.join(CTM_DIR, 'server.js');
  const root = tempRoot(t, 'split-server-');
 // The entry in the worktree is the split loader, not the program this case splits: plan the pinned
 // pre-split source (see pinnedEntrySource), and since apply reads the entry from its cwd, materialise
 // that source as the entry of a temp repo and run there. The worktree is never touched.
  const checkedInPlan = require('../tools/logical-source.js').planFor(entry);
  assert.ok(checkedInPlan && checkedInPlan.sourceSha256, `${entry}: the checked-in plan pins the source this case reproduces`);
  const source = pinnedEntrySource(entry, checkedInPlan.sourceSha256);
  const applyCwd = path.join(root, 'repo');
  fs.mkdirSync(path.dirname(path.join(applyCwd, entry)), { recursive: true });
  fs.writeFileSync(path.join(applyCwd, entry), source);
  fs.writeFileSync(path.join(applyCwd, '.gitattributes'), '# temp repo root for the split-file emit test\n');
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=split-emit@example.com', '-c', 'user.name=split-emit', 'commit', '-qm', 'base']]) {
    execFileSync('git', args, { cwd: applyCwd, stdio: 'ignore' });
  }

 // The plan is written OUTSIDE the repo (lint/split-plans/ is the lead's tree, not this test's), and the
 // dry-run tree outside it too, so this case never touches the worktree.
  const model = analyze(source, { kind: 'cjs' });
  const plan = makePlan(model, {
    entry,
    layoutDir: path.posix.join(CTM_DIR, 'server'),
    sourceSha256: scaffold.sha256(source),
  });
  assert.equal(plan.refusals.length, 0, `the planner refused server.js: ${JSON.stringify(plan.refusals)}`);
  const planPath = path.join(root, 'plan.json');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);

  const dryRun = path.join(root, 'dry');
  const applied = runApply(['--plan', planPath, '--dry-run', dryRun], { cwd: applyCwd });
  assert.equal(applied.code, 0);
  assert.ok(applied.files.size > 50, `expected a real split, got ${applied.files.size} file(s)`);

 // Every emitted file is at or under the plan's cap, and emit adds nothing to a file beyond the
 // header and exports footer the loader format calls for. The 1,000-line clause is a budget on STATEMENT
 // lines (`plan.target`); a part whose header requires many peers emits above it by exactly that
 // overhead — measured here, and reported rather than papered over.
  const overTarget = [];
  for (const [relative, text] of applied.files) {
    const lines = countLines(text);
    assert.ok(lines <= plan.cap, `${relative} is ${lines} lines, over plan.cap ${plan.cap}`);
    const budget = applied.budgets.get(relative);
    assert.ok(budget, `${relative}: no line budget reported`);
    assert.ok(budget.body <= plan.target, `${relative}: ${budget.body} statement lines, over plan.target ${plan.target}`);
    if (lines > plan.target) overTarget.push(`${relative} ${lines} lines (${lines - budget.body} header/footer)`);
  }
  assert.ok(overTarget.length < applied.files.size, 'plan.target is not binding at all; the plan is not really cut to it');

 // This dry run planned the current working bytes, which may include a pending merge.
 // Verify that exact captured input, rather than substituting the older HEAD entry.
  const verified = verifyTree({ plan, originalSource: source, model, planPath,
    planSha256: sha256(fs.readFileSync(planPath)),
    tree: relative => fs.readFileSync(path.join(dryRun, relative), 'utf8') });
  assert.equal(verified.ok, true, verified.lines.join('\n'));
  assert.ok(verified.lines.length > 50, 'verify reported almost nothing');
  assert.equal(verified.lines.filter((line) => !line.endsWith(' OK')).length, 0, verified.lines.join('\n'));

 // The emitted state module loads on its own. The emitted entry is NOT required: it boots the server.
 // Both paths are the tree's own: the state module under the CTM directory's emitted layout, and the
 // ledger under the name the writer derives from the ENTRY (slugFor, `/` -> `-`), which the export
 // renames along with the ledgers it ships (`packages-ctm-server.js.json`).
  execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(dryRun, ...CTM_DIR.split('/'), 'server', 'state.js'))})`]);
  assert.ok(fs.existsSync(path.join(dryRun, entry)), 'the entry keeps its path');
  assert.ok(fs.existsSync(path.join(dryRun, 'lint', 'split-manifests', `${slugFor(entry)}.json`)));
});

test('an emitted file that does not parse is a refusal, never a written tree (assertEmittedParses)', () => {
  const { assertEmittedParses } = require('../tools/split-file/rewrite-ops');
  assert.throws(
    () => assertEmittedParses(new Map([['app/init/01.js', 'configure({\n  S.__dirname,\n});\n']])),
    (error) => error.code === 'emitted-unparsable' && /app\/init\/01\.js:2:\d+/.test(error.message),
  );
  assert.doesNotThrow(() => assertEmittedParses(new Map([['app/init/01.js', 'configure({ __dirname: S.__dirname });\n'], ['app/index.html', '<not js>']])));
});

test('an indivisible class may relocate its freeze, but a packed init block may not', t => {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const source = [
    "'use strict';",
    'class LargeOwner {',
    '  constructor() { this.base = 7; }',
    ...Array.from({ length: 45 }, (_, n) => `  method${n}() { return this.base + ${n}; }`),
    '}',
    'module.exports = LargeOwner;',
    '',
  ].join('\n');
  const model = analyze(source, { entry: 'app/owner.js' });
  const planned = makePlan(model, { entry: 'app/owner.js', layoutDir: 'app/owner', target: 30, cap: 30,
    sourceSha256: sha256(source) });
  const emitted = emitCjs({ source, model, plan: planned });
  assert.equal(emitted.manifest.oversize.length, 1);
  assert.equal(emitted.manifest.oversize[0].name, 'LargeOwner');
  const dir = tempRoot(t, 'split-class-');
  writeTree(dir, emitted.files);
 // A fresh child owns the generated module and its require cache.
  execFileSync(process.execPath, ['-e',
    'const Owner = require(process.argv[1]); require("node:assert/strict").equal(new Owner().method44(), 51);',
    path.join(dir, 'app/owner.js')]);
  const packed = structuredClone(planned);
  packed.init = [{ id: '01', ranges: packed.init.flatMap(part => part.ranges) }];
  assert.throws(() => emitCjs({ source, model, plan: packed }),
    error => error?.code === 'emitted-over-cap', 'class plus other statements must still be split');
});


test('moved declared-input annotations resolve to the original tracked assets', t => {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const { parseDeclaredInputsFromText, declaredTestInputShas } = require('../tools/test-input-digest');
  const { buildGraph, selectTests } = require('../tools/test-impact-graph');
  for (const metadataFirst of [true, false]) {
    const root = tempRoot(t, 'split-declared-inputs-'), entry = 'app/check.js';
    const metadata = ['// @test-inputs: ../assets/ ./fixture.json', '  // @test-inputs: ./not-a-declaration.json'];
    const source = [
      ...(metadataFirst ? [...metadata, "'use strict';"] : ["'use strict';", ...metadata]),
      "const fs = require('node:fs');", "const path = require('node:path');",
      "function readFixture(f) { return fs.readFileSync(path.join(f.root, 'fixture.json'), 'utf8'); }",
      'const f = { root: process.env.FIXTURE_ROOT };', 'const first = readFixture(f);',
      'const padding = [', ...Array.from({ length: 45 }, (_, n) => `  ${n},`),
      '// @test-inputs: ./past-header-limit.json', '];',
      "const late = fs.readFileSync(path.join(f.root, 'fixture.json'), 'utf8');",
      'module.exports = { readFixture, first, late, padding };', '',
    ].join('\n');
    const model = analyze(source, { entry });
    const planned = makePlan(model, { entry, layoutDir: 'app/check', target: 40, cap: 1500,
      sourceSha256: sha256(source) });
    const emitted = emitCjs({ source, model, plan: planned });
    const wanted = parseDeclaredInputsFromText(path.join(root, entry), source).sort();
    const members = [...emitted.files].filter(([file]) => file.endsWith('.js'));
    const actual = [...new Set(members.flatMap(([file, text]) => parseDeclaredInputsFromText(path.join(root, file), text)))].sort();
    assert.deepEqual(actual, wanted, 'the physical file location must not change its declared inputs');
    assert.deepEqual(parseDeclaredInputsFromText(path.join(root, entry), emitted.entry).sort(), wanted,
      'the original test entry retains its declared inputs before the parser header limit');
    assert.ok(planned.parts.length > 0 && planned.init.length > 1, 'exercise function and late init readers');
    const readers = members.filter(([file]) => file.includes('/parts/') || file.includes('/init/'));
    for (const [file, text] of readers) {
      assert.deepEqual([...new Set(parseDeclaredInputsFromText(path.join(root, file), text))].sort(), wanted,
        `${file} must retain only the original declarations within its first 40 lines`);
      assert.equal(emitted.budgets.get(file).lines, countLines(text), 'metadata counts toward the same cap');
    }
    const verified = verifyTree({ plan: planned, originalSource: source, model,
      tree: file => emitted.files.get(file) });
    assert.equal(verified.ok, true, verified.lines.join('\n'));
    writeTree(root, new Map([...emitted.files, ['assets/a.txt', 'asset'], ['app/fixture.json', '{}']]));
    const blobs = new Map([['assets/a.txt', 'a'.repeat(40)], ['app/fixture.json', 'b'.repeat(40)]]);
    const expectedRows = declaredTestInputShas(root, entry, { blobShaOf: blobs, readText: () => source });
    assert.deepEqual(declaredTestInputShas(root, members.map(([file]) => file), { blobShaOf: blobs }), expectedRows);
    const graph = buildGraph(root, { roots: ['app'] });
    assert.equal(graph.scanErrors.size, 0, 'no ignored late annotation may become an invented input');
    for (const [file] of readers) {
      assert.deepEqual(declaredTestInputShas(root, file, { blobShaOf: blobs }), expectedRows,
        `${file} must retain the original asset SHA inputs independently of the entry`);
      assert.ok(graph.readEdges.get(file)?.has('app/fixture.json'), 'late readers own declared graph edges');
    }
    assert.ok(selectTests(graph, ['assets/a.txt'], { tests: [entry] }).selected.has(entry));
    assert.throws(() => declaredTestInputShas(root, 'app/check/init/01.js', { blobShaOf: blobs, readText: () => source }),
      /declared input not found:/, 'unrebased metadata is a causal failing control');
  }
});

test('shared bindings retain keys in shorthand destructuring assignments', () => {
  const vm = require('node:vm');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan } = require('../tools/split-file/plan');
  const source = [
    'let a, b, c, d, fallback = 7;',
    '({ a, b = fallback, nested: { c }, renamed: d } = { a: 1, nested: { c: 3 }, renamed: 4 });',
    'module.exports = { a, b, c, d };',
  ].join('\n');
  const entry = 'app/main.js';
  const model = analyze(source, { kind: 'cjs' });
  const split = plan(model, { entry, layoutDir: 'app/main', target: 1000, cap: 1500,
    sourceSha256: sha256(source) });
  const files = emitCjs({ source, model, plan: split }).files;
  const execute = tree => {
    const cache = new Map();
    const load = relative => {
      const filename = relative.endsWith('.js') ? relative : relative + '.js';
      if (cache.has(filename)) return cache.get(filename).exports;
      assert.ok(tree.has(filename), filename);
      const module = { exports: {} };
      cache.set(filename, module);
      const body = new vm.Script('(function(require, module, exports, __filename, __dirname) {\n'
        + tree.get(filename) + '\n})', { filename }).runInNewContext();
      body(specifier => load(path.posix.normalize(path.posix.join(path.posix.dirname(filename), specifier))),
        module, module.exports, filename, path.posix.dirname(filename));
      return module.exports;
    };
    return JSON.parse(JSON.stringify(load(entry)));
  };
  const expected = execute(new Map([[entry, source]]));
  assert.deepEqual(expected, { a: 1, b: 7, c: 3, d: 4 });
  assert.deepEqual(execute(files), expected);
});

test('CJS and shared-test finalization removes only outside-literal whitespace trivia before budgets', () => {
  const vm = require('node:vm');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const literals = ['`plain\n  \n\t\nlast`', '`raw\\n\n  \n\t\nlast`'];
  const comment = '/* retained comment\n  \nend comment */';
  const violations = [];
  for (const kind of ['cjs', 'node-test-shared']) {
    const entry = 'app/trivia.js';
    const source = [
      "'use strict';",
      ...(kind === 'node-test-shared' ? ["const { test } = require('node:test');"] : []),
      "const SINGLE = '  string \\t payload  '; \tconst PATTERN = /[ \\t]+/gu;",
      comment,
      'function plain() { return ' + literals[0] + '; }',
      'function tag(parts) { return { cooked: parts[0], raw: parts.raw[0] }; }',
      'function tagged() { return tag' + literals[1] + '; }',
      'function run() { return { plain: plain(), tagged: tagged(), single: SINGLE,',
      "  regexp: PATTERN.source, flags: PATTERN.flags, match: PATTERN.test(' \t') }; }",
      ...(kind === 'node-test-shared' ? [
        "test('fixture registration', () => { if (!run().match) throw new Error('fixture value changed'); });",
      ] : []),
      'module.exports = { run };',
      ...Array(35).fill(''),
    ].join('\n');
    const execute = tree => {
      const cache = new Map(), registered = [];
      const load = relative => {
        const filename = relative.endsWith('.js') ? relative : relative + '.js';
        if (cache.has(filename)) return cache.get(filename).exports;
        assert.ok(tree.has(filename), filename);
        const module = { exports: {} };
        cache.set(filename, module);
        const body = new vm.Script('(function(require, module, exports, __filename, __dirname) {\n'
          + tree.get(filename) + '\n})', { filename }).runInNewContext();
        body(specifier => {
          if (specifier === 'node:test') return { test: (title, callback) => { registered.push(title); callback(); } };
          return load(path.posix.normalize(path.posix.join(path.posix.dirname(filename), specifier)));
        }, module, module.exports, filename, path.posix.dirname(filename));
        return module.exports;
      };
      return { value: JSON.parse(JSON.stringify(load(entry).run())), registered };
    };
    const expected = execute(new Map([[entry, source]]));
    assert.equal(expected.value.plain, 'plain\n  \n\t\nlast');
    assert.equal(expected.value.tagged.raw, 'raw\\n\n  \n\t\nlast');
    assert.equal(expected.value.tagged.cooked, 'raw\n\n  \n\t\nlast');
    assert.equal(expected.value.single, '  string \t payload  ');
    assert.equal(expected.value.regexp, '[ \\t]+');
    assert.equal(expected.value.flags, 'gu');
    assert.deepEqual(expected.registered, kind === 'node-test-shared' ? ['fixture registration'] : []);
    const model = analyze(source, { entry, kind });
    const planned = makePlan(model, { entry, layoutDir: 'app/trivia', target: 1000, cap: CAP,
      sourceSha256: sha256(source) });
    planned.kind = kind;
    assert.deepEqual(planned.refusals, []);
    const emitted = emitCjs({ source, model, plan: planned });
    assert.ok(emitted.rewrites.inits.some(part => part.text.includes('\n \t\n')),
      'the real declaration rewrites must leave the whitespace-only indentation reproducer');
    assert.deepEqual(execute(emitted.files), expected, kind + ': values and registration order must survive');
    const joined = [...emitted.files.values()].join('\n');
    for (const literal of literals) assert.ok(joined.includes(literal), kind + ': literal bytes changed');
    assert.ok(joined.includes(comment), kind + ': comment content changed');
    for (const [file, text] of emitted.files) {
      assert.doesNotThrow(() => scaffold.parseFixtureSource(text), file);
      if (text.includes('\n \t\n')) violations.push(kind + ':' + file + ': leftover indentation');
      if (/\n\n$/.test(text)) violations.push(kind + ':' + file + ': redundant EOF');
      assert.equal(emitted.budgets.get(file).lines, countLines(text), file + ': budget must describe returned bytes');
      assert.ok(emitted.budgets.get(file).body <= countLines(text), file + ': statement budget includes no removed EOF trivia');
    }
    const repeated = emitCjs({ source, model, plan: planned });
    assert.deepEqual([...repeated.files], [...emitted.files], kind + ': deterministic output');
    const tight = structuredClone(planned);
    tight.cap = Math.max(...[...emitted.files.values()].map(text => countLines(text.replace(/\n+$/, '') + '\n')));
    try {
      const fitted = emitCjs({ source, model, plan: tight });
      assert.deepEqual(fitted.manifest.oversize, [], 'whitespace must not consume an oversize exception');
      for (const [file, text] of fitted.files) assert.ok(countLines(text) <= tight.cap, file);
    } catch (error) {
      if (error.code !== 'emitted-over-cap') throw error;
      violations.push(kind + ': removable EOF trivia was measured before finalization');
    }
  }
  assert.deepEqual(violations, [], 'actual emitCjs output must normalize only non-data whitespace');
});

test('CJS and shared-test finalization preserves init containers without a final newline', () => {
  const vm = require('node:vm');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const violations = [];
  for (const kind of ['cjs', 'node-test-shared']) {
    const entry = 'app/no-final-newline.js';
    const source = [
      "'use strict';",
      ...(kind === 'node-test-shared' ? ["const { test } = require('node:test');"] : []),
      "const VALUE = 'retained value';",
      'function run() { return VALUE; }',
      ...(kind === 'node-test-shared' ? ["test('retained registration', () => { if (run() !== VALUE) throw Error('value changed'); });"] : []),
      'module.exports = { run };',
    ].join('\n');
    assert.equal(source.endsWith('\n'), false);
    const model = analyze(source, { entry, kind });
    const planned = makePlan(model, { entry, layoutDir: 'app/no-final-newline', target: 1000,
      cap: CAP, sourceSha256: sha256(source) });
    planned.kind = kind;
    assert.deepEqual(planned.refusals, []);
    const emitted = emitCjs({ source, model, plan: planned });
    const unterminated = emitted.rewrites.inits.filter(part => !part.text.endsWith('\n'));
    assert.ok(unterminated.length > 0, kind + ': real raw init must reproduce the absent newline');
    for (const part of unterminated) {
      const text = emitted.files.get(part.relPath);
      if (text.endsWith('\n')) violations.push(kind + ':' + part.relPath + ': added final newline');
      const withoutLocations = (key, value) => ['start', 'end', 'loc', 'range'].includes(key) ? undefined : value;
      assert.equal(JSON.stringify(scaffold.parseFixtureSource(text), withoutLocations),
        JSON.stringify(scaffold.parseFixtureSource(part.text), withoutLocations), 'init AST must remain exact');
    }
    const registered = [], cache = new Map();
    const load = relative => {
      const file = relative.endsWith('.js') ? relative : relative + '.js';
      if (cache.has(file)) return cache.get(file).exports;
      assert.ok(emitted.files.has(file), file);
      const module = { exports: {} };
      cache.set(file, module);
      const body = new vm.Script('(function(require, module, exports, __filename, __dirname) {\n'
        + emitted.files.get(file) + '\n})', { filename: file }).runInNewContext();
      body(specifier => {
        if (specifier === 'node:test') return { test: (title, callback) => { registered.push(title); callback(); } };
        return load(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
      }, module, module.exports, file, path.posix.dirname(file));
      return module.exports;
    };
    assert.equal(load(entry).run(), 'retained value');
    assert.deepEqual(registered, kind === 'node-test-shared' ? ['retained registration'] : []);
    for (const [file, text] of emitted.files) {
      assert.doesNotThrow(() => scaffold.parseFixtureSource(text), file);
      assert.equal(emitted.budgets.get(file).lines, countLines(text), file);
      assert.ok(emitted.budgets.get(file).body <= countLines(text), file);
    }
    assert.deepEqual([...emitCjs({ source, model, plan: planned }).files], [...emitted.files]);
  }
  assert.deepEqual(violations, [], 'finalization must preserve an absent final newline');
});

test('CJS entry preserves its original hashbang before declared inputs and loader metadata', () => {
  const vm = require('node:vm');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const failures = [];
  for (const prefix of ['#!/usr/bin/env node\n', '#!/usr/bin/node --trace-warnings\r\n', '']) {
    const entry = 'app/cli.js';
    const source = prefix + [
      "'use strict';",
      '// @test-inputs: ../assets/input.json',
      'function answer() { return 42; }',
      'module.exports = { answer };',
      '',
    ].join('\n');
    const model = analyze(source, { entry });
    const planned = makePlan(model, { entry, layoutDir: 'app/cli', target: 900,
      cap: CAP, sourceSha256: sha256(source) });
    assert.deepEqual(planned.refusals, []);
    const emitted = emitCjs({ source, model, plan: planned });
    if (prefix && !emitted.entry.startsWith(prefix)) failures.push(prefix);
    if (!prefix) assert.equal(emitted.entry.startsWith('#!'), false);
    assert.ok(emitted.entry.split('\n').slice(0, 40).includes('// @test-inputs: ../assets/input.json'));
    assert.doesNotThrow(() => new vm.Script(emitted.entry));
    for (const [file, text] of emitted.files) {
      if (file !== entry) assert.equal(text.includes('#!'), false, file);
      assert.equal(emitted.budgets.get(file).lines, countLines(text), file);
    }
  }
  assert.deepEqual(failures, [], 'an executable entry must keep the exact interpreter line at byte zero');
});

test('header migration accepts only an initial interpreter directive before generated metadata', (t) => {
  const { run } = require('../tools/split-file/rewrite-generated-headers');
  const root = tempRoot(t, 'split-header-hashbang-');
  const entry = 'app/cli.js';
  const plan = { entry, layout: { state: 'app/cli/state.js' } };
  const header = require('../tools/split-file/emit-cjs').entryText(plan,
    { entryRequireDir: '.', directives: [], parts: [], inits: [] }, 'lint/split-plans/cli.json');
  const manifest = { kind: 'cjs', entry, files: [entry] };
  writeTree(root, new Map([['lint/split-manifests/cli.json', JSON.stringify(manifest)]]));
  const check = text => {
    writeTree(root, new Map([[entry, text]]));
    return run(['--check'], { cwd: root });
  };
  for (const prefix of ['#!/usr/bin/env node\n', '#!/usr/bin/node --trace-warnings\r\n', '']) {
    assert.equal(check(prefix + header).code, 0, JSON.stringify(prefix));
  }
  for (const prefix of ["'use strict';\n", '\n#!/usr/bin/env node\n', 'const value = 1;\n']) {
    const result = check(prefix + header);
    assert.equal(result.code, 1);
    assert.equal(result.results[0].verdict, 'NO-HEADER');
  }
  // An older header spelling: a label token in the first line and a different design citation. Synthetic
  // tokens stand in for the labels older templates carried.
  const legacy = header
    .replace(`${entry} -- the entry itself`, `${entry} (legacy-label). The entry itself`)
    .replace(/^\/\/ Design: .*$/m, `// Design: ${CTM_DIR}/docs/an-older-citation.html`);
  assert.notEqual(legacy, header);
  writeTree(root, new Map([[entry, '#!/usr/bin/env node\n' + legacy]]));
  assert.equal(run(['--check'], { cwd: root }).results[0].verdict, 'NEEDS-REWRITE');
  assert.equal(run([], { cwd: root }).code, 0);
  assert.equal(fs.readFileSync(path.join(root, entry), 'utf8'), '#!/usr/bin/env node\n' + header);
  // A line carrying the plan path is read by the verifiers, so it is never rewritten from a near match.
  const otherPlan = header.replace('// Plan: lint/split-plans/cli.json', '// Plan: lint/split-plans/other.json');
  writeTree(root, new Map([[entry, otherPlan]]));
  assert.equal(run(['--check'], { cwd: root }).results[0].verdict, 'UNRECOGNISED');
  // A hand-written member declares itself and is left alone.
  writeTree(root, new Map([[entry, '// Hand-written split entry loader for app/cli.js.\n\'use strict\';\n']]));
  const handWritten = run([], { cwd: root });
  assert.equal(handWritten.code, 0);
  assert.equal(handWritten.results[0].verdict, 'HAND-WRITTEN');
});

test('declaration initializers apply state and relative require rewrites in source order', (t) => {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const root = tempRoot(t, 'split-rhs-order-');
  const entry = 'app/main.js';
  const source = [
    "'use strict';",
    'let before = 3, after = 4;',
    "const immediate = [before, require('./dependency'), after],",
    "  { deferred } = callbacks(() => [before, require('./dependency'), after]);",
    'function callbacks(callback) { return { deferred: callback }; }',
    'function run() { before += 1; after += 1; return { immediate, deferred: deferred() }; }',
    'module.exports = { run };',
    '',
  ].join('\n');
  writeTree(root, new Map([[entry, source], ['app/dependency.js', 'module.exports = { value: 17 };\n']]));
  t.after(() => {
    for (const file of Object.keys(require.cache)) if (file.startsWith(`${root}${path.sep}`)) delete require.cache[file];
  });
  const absolute = path.join(root, entry);
  const dependency = scaffold.loadNativeModule(path.join(root, 'app/dependency.js'));
  const expected = scaffold.loadNativeModule(absolute).run();
  assert.deepEqual(expected, { immediate: [3, dependency, 4], deferred: [4, dependency, 5] });
  delete require.cache[scaffold.resolveNativeModule(absolute)];
  const model = analyze(source, { entry, kind: 'cjs' });
  const planned = makePlan(model, { entry, layoutDir: 'app/main', cap: CAP, target: 1000,
    sourceSha256: sha256(source) });
  const emitted = emitCjs({ source, model, plan: planned, planPath: 'lint/split-plans/app-main.json' });
  writeTree(root, emitted.files);
  const actual = scaffold.loadNativeModule(absolute).run();
  assert.deepEqual(actual, expected, 'both eager and deferred initializer reads preserve live state');
  assert.equal(actual.immediate[1], dependency, 'the emitted eager require resolves the original physical dependency');
  assert.equal(actual.deferred[1], dependency, 'the emitted nested callback resolves that same dependency');
  const verified = verifyTree({ plan: planned, originalSource: source, model,
    planPath: 'lint/split-plans/app-main.json',
    tree: file => emitted.files.get(file) });
  assert.equal(verified.ok, true, verified.lines.join('\n'));
});

