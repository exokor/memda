'use strict';
// @test-inputs: ../packages/ctm/lib/classic-script-asset.js ../packages/ctm/lib/env-flags.js

// The planner and the `plan` command.
// chain.js cuts + byte-identical determinism · server.js/db.js at --target 1000.
//
// Every write goes to a fresh temp directory: nothing in the repo is touched, so lint/split-plans/ is
// never created by a test run.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

const { analyze } = require('../tools/split-file/analyze.js');
const { plan, summarize } = require('../tools/split-file/plan.js');
const { main, sortValue } = require('../tools/split-file.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const { binScript } = require('../packages/shared/repo-root.js');

const ROOT = path.resolve(__dirname, '..');
// The CTM project's own directory spelling (this checkout's name vs 'packages/ctm' in the OSS
// export). The CLI prints repo-relative paths, and a RegExp literal cannot be
// path-mapped by the export, so the pattern is built from the layout table instead.
const CTM_DIR = projectDirs(ROOT).ctm;
const requireCtm = createRequire(path.join(ROOT, CTM_DIR, 'package.json'));
const CTM_DIR_RE = CTM_DIR.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
const BIN = path.join(ROOT, 'tools', 'split-file.js');
const CHAIN = path.join(ROOT, 'tests', 'fixtures', 'split-file', 'plan', 'chain.js');

function maintainedCompanionFixture() {
  const { sha256 } = require('../tools/split-file/browser-common');
  const { bindPlanCompanions, emitBrowserBatch } = require('../tools/split-file/browser-delivery');
  const families = [
    ['public/js/one.js', '(function () { window.One = 7; })();\n'],
    ['public/js/two.js', "(function () { const Two = { value: 8 }; window.Two = Two; if (typeof module !== 'undefined') module.exports = Two; })();\n"],
  ].map(([entry, source]) => {
    const model = analyze(source, { kind: 'browser-iife', entry });
    return { source, model, plan: plan(model, { entry, sourceSha256: sha256(source), target: 1000 }) };
  });
  const originals = new Map([
    ['public/index.html', '<!-- before -->\n  <script src="js/one.js?v=D"></script>\n<p>between</p>\n  <script src="js/two.js?v=D"></script>\n<!-- after -->\n'],
    ['public/m/index.html', '<script src="/js/two.js?v=M"></script>\n'],
    ['public/m/sw.js', "const SHELL_ASSETS = ['/other.js', '/js/two.js?v=M'];\nself.policy = 'kept';\n"],
  ]);
  const companions = new Map([...originals].map(([file, text]) => [file, { text, sha256: sha256(text), mode: 0o644 }]));
  const planFiles = new Map();
  for (const family of families) {
    bindPlanCompanions(family.plan, companions);
    family.planPath = `lint/split-plans/${family.plan.entry.replaceAll('/', '-').replace(/\.js$/, '')}.json`;
    const text = JSON.stringify(sortValue(family.plan), null, 2) + '\n';
    family.plan = JSON.parse(text);
    family.planSha256 = sha256(text);
    planFiles.set(family.planPath, Buffer.from(text));
  }
  const batch = emitBrowserBatch({ families, companions });
  const files = new Map([...batch.files].map(([file, text]) => [file, Buffer.from(text)]));
  for (const [file, bytes] of planFiles) files.set(file, bytes);
  const options = { entries: families.map(f => f.plan.entry), read: file => files.get(file), mode: () => 0o644 };
  return { families, originals, batch, files, options };
}

test('browser source preparation inverses only authenticated groups and preserves current outside bytes', () => {
  const f = maintainedCompanionFixture();
  const { prepareBrowserCompanionSources } = require('../tools/split-file/browser-companion-source');
  const { recoverBrowserCompanions } = require('../tools/split-file/browser-delivery');
  for (const file of f.originals.keys()) f.files.set(file, Buffer.from(`/* current before */\n${f.files.get(file)}\n/* current after */`));
 // The companion pin binds only the owned delivery groups:
 // bytes outside them are the page's own, so recovery keeps them verbatim instead of refusing.
  const recovered = recoverBrowserCompanions({ manifests: [...f.batch.manifests.values()],
    read: file => f.files.get(file)?.toString(), mode: f.options.mode });
  for (const [file, original] of f.originals) assert.equal(recovered.get(file).text,
    `/* current before */\n${original}\n/* current after */`);
  const result = prepareBrowserCompanionSources(f.options);
  for (const [file, original] of f.originals) assert.equal(result.companions.get(file).text,
    `/* current before */\n${original}\n/* current after */`);
  assert.equal(result.proofs.length, 3);
  assert.ok(result.proofs.every(row => row.outsideBytesExact));
  assert.equal(result.proofs.find(row => row.file === 'public/index.html').groups, 2);
});

test('browser source preparation validates maintained statement provenance without claiming historical source equality', () => {
  const f = maintainedCompanionFixture();
  const { prepareBrowserCompanionSources } = require('../tools/split-file/browser-companion-source');
  const owner = f.batch.manifests.get('public/js/one.js');
  const member = owner.browserFiles.find(file => f.files.get(file).includes(Buffer.from('= 7')));
  assert.ok(member);
  f.files.set(member, Buffer.from(f.files.get(member).toString().replace('= 7', '= 9')));
  const result = prepareBrowserCompanionSources(f.options);
  assert.notEqual(result.owners[0].logicalSha256, f.families[0].plan.sourceSha256,
    'the returned digest describes maintained source, never a fabricated original attestation');
  assert.equal(result.companions.get('public/index.html').text, f.originals.get('public/index.html'));
});

test('browser source preparation refuses incomplete, reordered, mixed and ambiguous owned HTML groups', () => {
  const { prepareBrowserCompanionSources } = require('../tools/split-file/browser-companion-source');
  const variants = [
    ['missing', (text, tags) => text.replace(tags[0], '')],
    ['duplicate', (text, tags) => text + tags[0]],
    ['reordered', (text, tags) => text.replace(tags.slice(0, 2).join('\n  '), tags.slice(0, 2).reverse().join('\n  '))],
    ['interleaved', (text, tags) => text.replace(tags[0], tags[0] + '\n<p>extra</p>')],
    ['attributes', (text, tags) => text.replace(tags[0], tags[0].replace('<script ', '<script defer '))],
    ['query token', (text, tags) => text.replace(tags[0], tags[0].replace('?v=D', '?v=OTHER'))],
    ['unknown member', text => text + '<script src="js/two/parts/unknown.js?v=D"></script>'],
    ['mixed original', text => text + '<script src="js/two.js?v=D"></script>'],
  ];
  for (const [label, change] of variants) {
    const f = maintainedCompanionFixture(), file = 'public/index.html';
    const text = f.files.get(file).toString(), tags = text.match(/<script[^>]*><\/script>/g);
    const changed = change(text, tags);
    assert.notEqual(changed, text, `${label} changes its actual fixture`);
    f.files.set(file, Buffer.from(changed));
    assert.throws(() => prepareBrowserCompanionSources(f.options), /BR-(?:COMPANION|ORDER)/, label);
  }
});

test('browser source preparation refuses SW group, metadata, mode and raw encoding substitutions', () => {
  const { prepareBrowserCompanionSources } = require('../tools/split-file/browser-companion-source');
  for (const label of ['missing SW', 'duplicate SW', 'unknown SW', 'record', 'plan', 'mode', 'UTF-8']) {
    const f = maintainedCompanionFixture(), file = 'public/m/sw.js';
    const row = f.batch.manifests.get('public/js/two.js'), text = f.files.get(file).toString();
    const asset = text.match(/'\/js\/two\/[^']+'/)[0];
    if (label === 'missing SW') f.files.set(file, Buffer.from(text.replace(asset + ',', '')));
    if (label === 'duplicate SW') f.files.set(file, Buffer.from(text.replace(asset, asset + ', ' + asset)));
    if (label === 'unknown SW') f.files.set(file, Buffer.from(text.replace(asset, "'/js/two/parts/unknown.js', " + asset)));
    if (label === 'record') {
      const record = JSON.parse(f.files.get(row.logical.recordPath)); record.owner = 'public/js/foreign.js';
      f.files.set(row.logical.recordPath, Buffer.from(JSON.stringify(record)));
    }
    if (label === 'plan') {
      const planned = 'lint/split-plans/public-js-two.json'; f.files.set(planned, Buffer.from('{}\n'));
    }
    if (label === 'mode') f.options.mode = target => target === file ? 0o755 : 0o644;
    if (label === 'UTF-8') f.files.set(file, Buffer.from([0xff]));
    assert.throws(() => prepareBrowserCompanionSources(f.options), /BR-(?:COMPANION|ORDER|LOGICAL)/, label);
  }
});

function planFixture(entry, target, repoRoot = ROOT) {
  const source = fs.readFileSync(entry, 'utf8');
  const model = analyze(source, { kind: 'cjs' });
  const base = path.basename(entry).replace(/\.[^.]*$/, '');
  const planned = plan(model, {
    entry: path.relative(repoRoot, entry),
    target,
    cap: 1500,
    layoutDir: path.join(path.dirname(path.relative(repoRoot, entry)), base),
    sourceSha256: 'sha256-of-fixture',
  });
  return { model, planned, stats: summarize(model, planned) };
}

function linesOf(ranges) {
  return ranges.reduce((total, [start, end]) => total + end - start + 1, 0);
}

function runCli(args, cwd = ROOT) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

function planThroughMain(entry, source, extraArgs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-main-'));
  const cwd = process.cwd();
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  let stdout = '';
  let stderr = '';
  try {
    const file = path.join(dir, entry);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    const publicAt = entry.indexOf('public/');
    if (publicAt >= 0 && entry.endsWith('.js')) {
      const served = entry.slice(0, publicAt + 'public'.length);
      fs.writeFileSync(path.join(dir, served, 'index.html'),
        `<script src="${path.posix.relative(served, entry)}"></script>`);
    }
    process.chdir(dir);
    process.stdout.write = (chunk) => { stdout += chunk; return true; };
    process.stderr.write = (chunk) => { stderr += chunk; return true; };
    const code = main(['plan', entry, '--target', '1000', '--cap', '1200', '--out', 'plan.json', ...extraArgs]);
    const written = fs.existsSync('plan.json') ? JSON.parse(fs.readFileSync('plan.json', 'utf8')) : null;
    return { code, stdout, stderr, written };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a part alias never equals a name a statement binds locally (the restoreTask shadowing of the first real split)', () => {
 // Part slugs come from the functions' shared prefix: restoreTaskOrder/restoreTaskGap -> `restore-task` ->
 // alias `restoreTask`, which is no top-level binding -- but runRestore binds a local `restoreTask`.
  const pad = (n) => Array.from({ length: n }, (_v, i) => `  const filler${i} = ${i};`).join('\n');
  const source = [
    `function restoreTaskOrder(rows) {\n${pad(30)}\n  return rows;\n}`,
    `function restoreTaskGap(ms) {\n${pad(30)}\n  return ms;\n}`,
    `function runRestore(rows) {\n  for (const restoreTask of restoreTaskOrder(rows)) restoreTaskGap(restoreTask.ms);\n${pad(30)}\n}`,
    'module.exports = { runRestore };',
    '',
  ].join('\n');
  const model = analyze(source, { kind: 'cjs' });
  assert.ok(model.statements.some((statement) => (statement.localNames || []).includes('restoreTask')), 'the analyzer records the local');
  const planned = plan(model, { entry: 'app/restore.js', layoutDir: 'app/restore', target: 40, cap: 1500, sourceSha256: 'x'.repeat(64) });
  const restorePart = planned.parts.find((part) => part.names.includes('restoreTaskOrder'));
  assert.ok(restorePart, JSON.stringify(planned.parts));
  assert.notEqual(restorePart.alias, 'restoreTask', 'the alias must not shadow-collide with the loop variable');
  const locals = new Set(model.statements.flatMap((statement) => statement.localNames || []));
  for (const part of planned.parts) assert.equal(locals.has(part.alias), false, `${part.alias} collides with a local`);
  assert.equal(new Set(planned.parts.map((part) => part.alias)).size, planned.parts.length);
});

test('plan(plan/chain.js, target 40) cuts the chain and reports the crossing count', (t) => {
  const { model, planned, stats } = planFixture(CHAIN, 40);
  t.diagnostic(`plan: tests/fixtures/split-file/plan/chain.js parts=${stats.parts} init=${stats.init} crossRefs=${stats.crossRefs} maxPartLines=${stats.maxPartLines} maxInitLines=${stats.maxInitLines}`);

  assert.deepEqual(planned.parts.map((part) => part.names), [
    ['chainStep1', 'chainStep2', 'chainStep3'],
    ['chainStep4', 'chainStep5', 'chainStep6', 'chainStep7', 'chainStep8', 'chainStep9', 'chainStep10', 'chainStep11', 'chainStep12'],
  ]);
  assert.deepEqual(planned.parts.map((part) => part.id), ['01-chain-step1', '02-chain-step4']);
 // both aliases collide with a top-level binding name, so they are prefixed with `p`
  assert.deepEqual(planned.parts.map((part) => part.alias), ['pchainStep1', 'pchainStep4']);
 // A statement's line range starts where the previous statement ended, so the first function of a part
 // carries one extra line; the function budget is target minus the header reserve (40 − 4 = 36):
 // 3 functions = 13 lines, 9 functions = 36 lines.
  assert.deepEqual(planned.parts.map((part) => linesOf(part.ranges)), [13, 36]);
  assert.ok(planned.parts.every((part) => linesOf(part.ranges) <= 40));

 // Twelve chained functions cannot fit one 40-line part, and every cut through the chain crosses one edge.
 // 11 chained calls plus the two edges owned by evaluated statements (chainStep1(); and the export object).
  assert.equal(model.edges.length, 13);
  assert.equal(stats.crossRefs, 1);
  assert.equal(stats.parts, 2);
  assert.equal(stats.maxPartLines, 36);

 // init holds every evaluated statement in original order, cut only between statements.
  assert.deepEqual(planned.init, [{ id: '01', ranges: [[1, 2], [2, 3], [3, 4], [41, 42]] }]);
  assert.equal(stats.init, 1);
  assert.equal(stats.maxInitLines, 8);

 // state.kinds is the declaration kind of every state name, straight from the Model -- the
 // normalized logical view needs it to put `const`/`let` back on an emitted `S.<name> = …`.
  assert.deepEqual(planned.state, {
    mutable: ['chainHits'],
    bound: [],
    pure: ['CHAIN_START'],
    kinds: { CHAIN_START: 'const', chainHits: 'let' },
  });
  assert.deepEqual(planned.refusals, []);
  assert.deepEqual(planned.ledgers, { relocate: [], retarget: [], regenerate: [], manual: [] });
  assert.deepEqual(planned.layout, { dir: 'tests/fixtures/split-file/plan/chain', state: 'state.js', parts: 'parts', init: 'init' });
  assert.deepEqual(planned.notes, []);

 // Determinism: the same model planned twice serialises byte-identically.
  const again = planFixture(CHAIN, 40);
  assert.equal(JSON.stringify(sortValue(planned)), JSON.stringify(sortValue(again.planned)));
});

test('the plan command is byte-deterministic and exits 0 for a clean file', (t) => {
  const first = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-plan-'));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-plan-'));
  t.after(() => fs.rmSync(first, { recursive: true, force: true }));
  t.after(() => fs.rmSync(second, { recursive: true, force: true }));
  const one = path.join(first, 'chain.json');
  const two = path.join(second, 'chain.json');

  const runOne = runCli(['plan', path.relative(ROOT, CHAIN), '--target', '40', '--out', one]);
  const runTwo = runCli(['plan', path.relative(ROOT, CHAIN), '--target', '40', '--out', two]);
  t.diagnostic(`cli: ${runOne.stdout.trim()}`);
  assert.equal(runOne.status, 0);
  assert.equal(runTwo.status, 0);
  assert.equal(runOne.stdout, 'plan: tests/fixtures/split-file/plan/chain.js parts=2 init=1 crossRefs=1 maxPartLines=36 maxInitLines=8\n');
  assert.equal(runTwo.stdout, runOne.stdout);
  assert.equal(fs.readFileSync(two, 'utf8'), fs.readFileSync(one, 'utf8'));
  assert.equal(fs.readFileSync(one, 'utf8').endsWith('\n'), true);
});

test('plan dispatcher: unknown commands exit 2 with a message; apply/verify/window/rebase dispatch', () => {
  for (const command of ['window', 'rebase']) {
    const run = runCli([command]);
    assert.notEqual(run.status, 0);
    assert.doesNotMatch(run.stderr, /not implemented/);
  }
  const applyNoPlan = runCli(['apply']);
  assert.notEqual(applyNoPlan.status, 0);
  assert.doesNotMatch(applyNoPlan.stderr, /not implemented/);
  const unknown = runCli(['frobnicate']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command frobnicate/);
  const noArgs = runCli([]);
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stderr, /^usage: node tools\/split-file\.js plan/);
});

test('plan(packages/ctm/server.js, target 1000) stays inside every bound', { timeout: 300000 }, (t) => {
  const entry = path.join(ROOT, 'packages', 'ctm', 'server.js');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-plan-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const out = path.join(scratch, 'server-plan.json');

  const started = Date.now();
  const { model, planned, stats } = planFixture(entry, 1000);
  const run = runCli(['plan', 'packages/ctm/server.js', '--target', '1000', '--out', out]);
  const elapsed = Date.now() - started;
  t.diagnostic(`cli: ${run.stdout.trim()}`);

  assert.equal(run.status, 0);
  assert.equal(run.stdout, `plan: packages/ctm/server.js parts=${stats.parts} init=${stats.init} crossRefs=${stats.crossRefs} maxPartLines=${stats.maxPartLines} maxInitLines=${stats.maxInitLines}\n`);
  t.diagnostic(`analyze + plan: ${elapsed} ms`);

  assert.equal(model.refusals.length, 0);
  assert.equal(planned.refusals.length, 0);
  assert.ok(stats.crossRefs <= 1577, `crossRefs ${stats.crossRefs} exceeds the naive contiguous bound 1577`);
  assert.ok(stats.maxPartLines <= 1000, `maxPartLines ${stats.maxPartLines} exceeds target 1000`);
  assert.ok(stats.maxInitLines <= 1000, `maxInitLines ${stats.maxInitLines} exceeds target 1000`);
  assert.ok(planned.parts.every((part) => linesOf(part.ranges) <= 1000));
  assert.ok(planned.init.every((file) => linesOf(file.ranges) <= 1000));
 // every part names functions, and every top-level function is placed exactly once
  const placed = planned.parts.flatMap((part) => part.names);
  const functions = [...model.bindings.values()].filter((binding) => binding.kind === 'function').map((binding) => binding.name);
  assert.equal(placed.length, functions.length);
  assert.deepEqual([...placed].sort(), [...functions].sort());
  assert.equal(new Set(planned.parts.map((part) => part.alias)).size, planned.parts.length);
});

test('plan(packages/ctm/db.js, target 1000) reports exactly the _yieldToEventLoop duplicate', { timeout: 300000 }, (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-plan-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
 // The production duplicate was removed by the DB split. Keep the exact refusal
 // and oversized-function contracts in an explicit synthetic DB-shaped fixture.
  const entry = path.join(scratch, CTM_DIR, 'db.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  const source = 'function _yieldToEventLoop() { return Promise.resolve(); }\n'
    + 'function _yieldToEventLoop() { return Promise.resolve(); }\n'
    + 'function oversized() {\n' + '  void 0;\n'.repeat(1239) + '}\n';
  fs.writeFileSync(entry, source);
  const out = path.join(scratch, 'db-plan.json');
  const run = runCli(['plan', `${CTM_DIR}/db.js`, '--target', '1000', '--out', out], scratch);
  t.diagnostic(`cli: ${run.stdout.trim()}`);

  assert.equal(run.status, 3); // refused, but the plan is still written for a human to read
  const duplicateLine = fs.readFileSync(entry, 'utf8').split('\n')
    .flatMap((line, index) => (/^(?:async )?function _yieldToEventLoop\(/.test(line) ? [index + 1] : []))[1];
  assert.ok(duplicateLine, 'the duplicate fixture declares _yieldToEventLoop twice');
  assert.match(run.stdout, new RegExp(`^refuse: duplicate-name ${CTM_DIR_RE}\\/db\\.js:${duplicateLine} `, 'm'));
  const written = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(written.refusals.length, 1);
  assert.equal(written.refusals[0].code, 'duplicate-name');

  const { planned, stats } = planFixture(entry, 1000, scratch);
  assert.equal(planned.refusals.length, 1);
  assert.ok(stats.maxPartLines > 1000); // one 1,241-line function cannot be cut — reported, not hidden
  assert.ok(planned.notes.some((note) => /more than the part budget \d+/.test(note)));
});

for (const entry of ['public/js/app/approvals-ui.js', 'nested/app/public/js/terminal/runtime-02.js']) {
  test(`auto plan refuses a classic browser script at ${entry}`, () => {
    const result = planThroughMain(entry, 'var count = 0;\nfunction increment() { count += 1; return count; }\n');
    assert.equal(result.code, 2, result.stdout || result.stderr);
    assert.match(result.stderr, /kind-not-implemented/);
    assert.equal(result.stdout, '');
    assert.equal(result.written, null, 'an unsupported browser script must not publish a CJS plan');
  });
}

for (const entry of ['public/js/app/approvals-ui.js', 'nested/app/public/js/terminal/runtime-02.js']) {
  test(`explicit browser-classic plan admits byte-preserving members at ${entry}`, () => {
    const result = planThroughMain(entry, 'var count = 0;\nfunction increment() { count += 1; return count; }\n',
      ['--kind', 'browser-classic']);
    assert.equal(result.code, 0, result.stdout || result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.written.version, 3);
    assert.equal(result.written.kind, 'browser-classic');
    assert.equal(result.written.entry, entry);
    assert.deepEqual(result.written.chunks.flatMap(chunk => chunk.statementIds), ['s0001', 's0002']);
  });
}

test('explicit CJS remains a deliberate contract even for a public path', () => {
  const result = planThroughMain('public/shared.js', 'function value() { return 1; }\nmodule.exports = { value };\n', ['--kind', 'cjs']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.written.kind, 'cjs');
  assert.equal(result.written.entry, 'public/shared.js');
  assert.deepEqual(result.written.refusals, []);
});

test('auto plan preserves backend, public-neighbor, IIFE, HTML and node:test kinds', () => {
  const ordinary = 'function value() { return 1; }\nmodule.exports = { value };\n';
  const nodeTest = "const { test } = require('node:test');\ntest('value', () => {});\n";
  const cases = [
    ['lib/backend.js', ordinary, [], 'cjs'],
    ['publicity/backend.js', ordinary, [], 'cjs'],
    ['public/widget.js', '(function () {\nfunction value() { return 1; }\nwindow.Widget = { value };\n})();\n', [], 'browser-iife'],
    ['public/index.html', '<html><script>\nfunction value() { return 1; }\nwindow.value = value;\n</script></html>\n', [], 'html-inline'],
    ['tests/value.test.js', nodeTest, [], 'node-test'],
    ['tests/shared.test.js', nodeTest, ['--layout', 'shared-entry'], 'node-test-shared'],
  ];
  for (const [entry, source, args, kind] of cases) {
    const result = planThroughMain(entry, source, args);
    assert.equal(result.code, 0, `${entry}: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.equal(result.written.kind, kind, entry);
    assert.deepEqual(result.written.refusals, [], entry);
  }
});

test('browser v2: planner caps actual part and init wrappers rather than transferring the retired IIFE allowance', () => {
  const { buildBrowserCode } = require('../tools/split-file/browser-provenance');
  const { measureSource } = require('../tools/function-size-lint');
  const { sha256 } = require('../tools/split-file/emit-cjs');
  const entry = 'public/js/packed.js';
  const source = `(function () {\n${Array.from({ length: 240 }, (_, i) => `  window.value${i} = ${i};`).join('\n')}\n})();\n`;
  const model = analyze(source, { kind: 'browser-iife', entry });
  const planned = plan(model, { entry, sourceSha256: sha256(source) });
  assert.ok(planned.init.length >= 2);
  const built = buildBrowserCode({ source, model, plan: planned });
  for (const [file, text] of built.files) {
    if (file === built.coreRel) continue;
    assert.ok(measureSource(text)[0].own <= 200, file);
    assert.ok(text.split('\n').length <= 1201, file);
  }
});

test('browser v2: an indivisible evaluated statement cannot borrow the original outer-function ceiling', () => {
  const { sha256 } = require('../tools/split-file/emit-cjs');
  const entry = 'public/js/atomic.js';
  const source = `(function () {\n  if (window.ready) {\n${Array.from({ length: 205 }, (_, i) => `    window.value${i} = ${i};`).join('\n')}\n  }\n})();\n`;
  const model = analyze(source, { kind: 'browser-iife', entry });
  assert.throws(() => plan(model, { entry, sourceSha256: sha256(source) }), error => error.code === 'BR-FUNCTION');
});

function classicFixture(source, { entry = 'public/js/classic.js', target = 7, cap = 1200 } = {}) {
  const { analyzeClassic, planClassic } = require('../tools/split-file/analyze-browser-classic');
  const { emitClassicBatch } = require('../tools/split-file/emit-browser-classic');
  const { sha256 } = require('../tools/split-file/browser-common');
  const { classicPlanPath } = require('../tools/logical-classic-source');
  const model = analyzeClassic(source, { entry });
  const planned = planClassic(model, { entry, target, cap });
  const planBytes = `${JSON.stringify(sortValue(planned), null, 2)}\n`;
  const family = { source, model, plan: planned, planSha256: sha256(planBytes), planBytes };
  const batch = emitClassicBatch({ families: [family] });
  const manifest = batch.manifests.get(entry);
  const current = new Map(batch.files);
  current.set(classicPlanPath(entry), planBytes);
  return { entry, source, model, planned, family, batch, manifest, current, read: file => current.get(file) };
}

function classicDiskFixture(t, source = 'var value = "é";\nfunction read() { return value; }\n', options = {}) {
  const fixture = classicFixture(source, options);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-classic-family-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of fixture.current) {
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text, { mode: 0o644 });
    fs.chmodSync(absolute, 0o644);
  }
  return { ...fixture, root };
}

function writeClassicFixtureFile(fixture, file, bytes) {
  fixture.current.set(file, bytes);
  fs.writeFileSync(path.join(fixture.root, file), bytes);
}

function classicCatalog(fixture) {
  const { metadataCatalog } = require('../tools/split-file/relocate-test-family');
  const { sourceAt } = require('../tools/split-file/classic-operations');
  const directory = path.join(fixture.root, 'lint', 'split-manifests');
  const inventory = fs.readdirSync(directory).sort().map(name => {
    const file = `lint/split-manifests/${name}`;
    return { file, text: sourceAt(fixture.root, file) };
  });
  return metadataCatalog(inventory, file => sourceAt(fixture.root, file));
}

function classicDeclaredGraph(entry) {
  return {
    readEdges: new Map([['tests/first.test.js', new Set([entry])], ['tests/second.test.js', new Set([entry])]]),
    readReverse: new Map([[entry, new Set(['tests/first.test.js', 'tests/second.test.js'])]]),
  };
}

function classicRead(fixture, overrides = {}) {
  const { readClassicLogicalSource } = require('../tools/logical-classic-source');
  return readClassicLogicalSource(fixture.entry, { plan: fixture.planned, manifest: fixture.manifest,
    read: fixture.read, ...overrides });
}

function classicRelocations(fixture, overrides = {}) {
  const { deriveClassicFunctionRelocations } = require('../tools/split-file/classic-function-origins');
  return deriveClassicFunctionRelocations({ ...fixture.family, manifest: fixture.manifest,
    files: fixture.current, baseline: { functions: {} }, ...overrides });
}

function classicCapture(fixture) {
  const { createClassicAssetResolver, parseClassicEntry } = requireCtm('./lib/classic-script-asset');
  const descriptor = parseClassicEntry(Buffer.from(fixture.current.get(fixture.entry)));
  const byUrl = new Map([[descriptor.entryUrl, Buffer.from(fixture.current.get(fixture.entry))],
    ...descriptor.members.map(member => [member.url, Buffer.from(fixture.current.get(member.file))])]);
  const resolver = createClassicAssetResolver({ readBootAsset: url => byUrl.get(url),
    readAsset: () => { throw new Error('fixture primary must use captured boot members'); }, bootIdentity: 'classic-fixture' });
  return resolver.resolve(descriptor.entryUrl, byUrl.get(descriptor.entryUrl));
}

test('classic v3: reserved leading descriptors and members cannot be analyzed as authored programs', () => {
  const { analyzeClassic } = require('../tools/split-file/analyze-browser-classic');
  const entry = 'public/js/classic.js';
  for (const marker of ['// @split-classic-entry', '// @split-classic-member']) {
    for (const suffix of ['', ' v3 served-classic-program\nvar value = 1;\n', ' v999 unknown\n']) {
      const source = marker + suffix;
      assert.throws(() => analyzeClassic(source, { entry }), error => error.code === 'BC-SOURCE');
      assert.throws(() => analyzeClassic(Buffer.from(source), { entry }), error => error.code === 'BC-SOURCE');
    }
    for (const source of [
      `// authored preface\n${marker} v3\nvar value = 1;\n`,
      `/* ${marker} v3 */\nvar value = 1;\n`,
      `var literal = ${JSON.stringify(marker)};\n`,
      `var template = \`${marker}\`;\n`,
      ` ${marker} v3\nvar value = 1;\n`,
    ]) {
      assert.equal(analyzeClassic(source, { entry }).source, source, 'a non-leading authored lookalike has no reserved role');
    }
  }
});

test('classic v3: maximal valid target selection retains exact canonical plan bytes', () => {
  const { analyzeClassic, planClassic } = require('../tools/split-file/analyze-browser-classic');
  const { sha256 } = require('../tools/split-file/browser-common');
  const source = 'var first = "é";\n// kept\nvar second = 2;\nfunction get() { return first; }\n';
  const entry = 'public/js/classic.js';
  const model = analyzeClassic(source, { entry });
  const planned = planClassic(model, { entry, target: 4, cap: 6 });
  const expected = {
    version: 3, kind: 'browser-classic', entry, sourceSha256: sha256(source), target: 4, cap: 6,
    layout: { dir: 'public/js/classic', parts: 'parts' },
    statements: [
      { id: 's0001', type: 'VariableDeclaration', start: 0, end: 16, byteRange: [0, 17], lines: [1, 1] },
      { id: 's0002', type: 'VariableDeclaration', start: 25, end: 40, byteRange: [26, 41], lines: [3, 3] },
      { id: 's0003', type: 'FunctionDeclaration', start: 41, end: 73, byteRange: [42, 74], lines: [4, 4] },
    ],
    chunks: [
      { id: '01', file: 'public/js/classic/parts/01.js', start: 0, end: 25, byteRange: [0, 26], statementIds: ['s0001'] },
      { id: '02', file: 'public/js/classic/parts/02.js', start: 25, end: 74, byteRange: [26, 75], statementIds: ['s0002', 's0003'] },
    ],
  };
  assert.equal(`${JSON.stringify(sortValue(planned), null, 2)}\n`, `${JSON.stringify(sortValue(expected), null, 2)}\n`);
});

test('classic v3: contiguous byte ranges preserve comments, UTF8, CRLF, directives and ASI', () => {
  const { parseClassicEntry, classicMemberHeader } = requireCtm('./lib/classic-script-asset');
  const { functionsIn } = require('../tools/split-file/browser-provenance');
  const { countLines } = require('../tools/split-file/rewrite-ops');
  const { parseClassicScript } = require('../tools/split-file/analyze-browser-classic');
  const source = '\ufeff/* préface 🛰️\r\n still one comment */\r\n"use strict";\r\n'
    + 'let café = "😀" // trailing é\r\n/* between\r\n 😀 */\r\n'
    + 'const result = café\r\n;[1].forEach(function each(value) { café += value; });\r\n'
    + 'function read() { return café; }\r\n// tail without newline: 完';
  const fixture = classicFixture(source, { target: 7, cap: 11 });
  assert.equal(classicRead(fixture), source);
  assert.ok(fixture.planned.chunks.length > 1);
  assert.equal(JSON.stringify(fixture.planned), JSON.stringify(classicFixture(source, { target: 7, cap: 11 }).planned));
  const descriptor = parseClassicEntry(Buffer.from(fixture.batch.files.get(fixture.entry)));
  const payloads = [];
  let previousByte = 0, previousOffset = 0;
  for (const [index, chunk] of fixture.planned.chunks.entries()) {
    assert.equal(chunk.start, previousOffset);
    assert.equal(chunk.byteRange[0], previousByte);
    const text = fixture.batch.files.get(chunk.file);
    const header = classicMemberHeader({ entry: fixture.entry, sourceSha256: fixture.planned.sourceSha256, index: index + 1 });
    assert.equal(text.slice(0, header.length), header);
    const payload = text.slice(header.length);
    assert.equal(payload, source.slice(chunk.start, chunk.end));
    assert.deepEqual(chunk.byteRange, [Buffer.byteLength(source.slice(0, chunk.start)), Buffer.byteLength(source.slice(0, chunk.end))]);
    assert.equal(descriptor.members[index].payloadBytes, Buffer.byteLength(payload));
    assert.ok(countLines(text) <= 11);
    assert.doesNotThrow(() => parseClassicScript(text));
    payloads.push(Buffer.from(payload));
    previousByte = chunk.byteRange[1]; previousOffset = chunk.end;
  }
  assert.equal(previousByte, Buffer.byteLength(source));
  assert.equal(previousOffset, source.length);
  assert.deepEqual(Buffer.concat(payloads), Buffer.from(source));
  assert.deepEqual(fixture.planned.chunks.flatMap(chunk => chunk.statementIds), fixture.planned.statements.map(row => row.id));
  assert.equal(fixture.manifest.functionOrigins.length, functionsIn(source).length);
  for (const statement of fixture.planned.statements) {
    assert.deepEqual(statement.byteRange, [Buffer.byteLength(source.slice(0, statement.start)), Buffer.byteLength(source.slice(0, statement.end))]);
  }
  assert.equal(fixture.batch.files.has('plan.json'), false);
  assert.ok([...fixture.batch.modes.values()].every(mode => mode === 0o644));
});

test('classic v3: whole Script early errors, unsafe inputs and impossible atomic caps refuse before publication', () => {
  const { analyzeClassic, planClassic } = require('../tools/split-file/analyze-browser-classic');
  const entry = 'public/js/classic.js';
  for (const source of ['let repeated;\nlet repeated;\n', 'return 1;\n', 'export const value = 1;\n', '#!/usr/bin/env node\nvar value = 1;\n']) {
    assert.throws(() => analyzeClassic(source, { entry }), error => error.code === 'BC-SYNTAX');
  }
  assert.throws(() => analyzeClassic(Buffer.from([0x76, 0x61, 0x72, 0xff]), { entry }), error => error.code === 'BC-UTF8');
  assert.throws(() => analyzeClassic('var text = "\ud800";', { entry }), error => error.code === 'BC-UTF8');
  assert.throws(() => analyzeClassic('var value = 1;', { entry: '../public/owner.js' }));
  const atomic = `function atomic() {\n${Array.from({ length: 10 }, () => '  value += 1;').join('\n')}\n}\n`;
  const model = analyzeClassic(atomic, { entry });
  assert.throws(() => planClassic(model, { entry, target: 6, cap: 13 }), error => error.code === 'BC-CAP');
  const planned = planClassic(model, { entry, target: 6, cap: 14 });
  assert.equal(planned.chunks.length, 1, 'a whole statement may exceed target while remaining inside the hard cap');
  for (const options of [{ target: 2 }, { target: 10, cap: 9 }, { target: 5, cap: 1201 }]) {
    assert.throws(() => planClassic(model, { entry, ...options }), error => error.code === 'BC-CAP');
  }
  const sameLine = analyzeClassic('var a = 1; var b = 2;\nvar c = 3;\n', { entry });
  const packed = planClassic(sameLine, { entry, target: 3, cap: 4 });
  assert.deepEqual(packed.chunks[0].statementIds, ['s0001', 's0002'], 'no mid-line cut through authored syntax');
  const directive = 'var first = 1;\n"use strict";\nwith ({ value: 2 }) { first = value; }\n';
  assert.equal(classicRead(classicFixture(directive, { target: 3, cap: 5 })), directive,
    'a newly leading strict directive cannot force an invalid physical member');
  const trivia = 'var first = 1;\n' + '// preserved line comment\n'.repeat(20) + 'var last = 2;\n';
  const triviaFixture = classicFixture(trivia, { target: 5, cap: 6 });
  assert.equal(classicRead(triviaFixture), trivia, 'long runs of complete trivia can occupy bounded members');
  assert.ok(triviaFixture.planned.chunks.some(chunk => chunk.statementIds.length === 0));
});

test('classic v3: exact caller plan bytes, canonical coordinates and model/source binding are mandatory', () => {
  const { emitClassicBatch } = require('../tools/split-file/emit-browser-classic');
  const { sha256 } = require('../tools/split-file/browser-common');
  const fixture = classicFixture('var value = 1;\nfunction read() { return value; }\n');
  const refuse = override => assert.throws(() => emitClassicBatch({ families: [{ ...fixture.family, ...override }] }), /^.*BC-/);
  refuse({ source: fixture.source.replace('= 1', '= 2') });
  refuse({ model: { ...fixture.model, originalSource: 'different' } });
  refuse({ planSha256: undefined });
  refuse({ planSha256: '0'.repeat(64) });
  refuse({ planBytes: fixture.family.planBytes + ' ', planSha256: sha256(fixture.family.planBytes) });
  for (const alter of [
    plan => { plan.chunks[0].start += 1; },
    plan => { plan.chunks[0].byteRange[1] += 1; },
    plan => { plan.chunks[0].file = 'public/js/another/parts/01.js'; },
    plan => { plan.statements[0].lines[0] += 1; },
    plan => { plan.chunks[0].statementIds.push('s0001'); },
  ]) {
    const changed = structuredClone(fixture.planned); alter(changed); refuse({ plan: changed });
  }
  const exact = fixture.family.planBytes + ' ';
  const accepted = emitClassicBatch({ families: [{ ...fixture.family, planBytes: exact, planSha256: sha256(exact) }] });
  assert.equal(accepted.manifests.get(fixture.entry).planSha256, sha256(exact), 'never substitute a rebuilt plan digest');
  assert.throws(() => emitClassicBatch({ families: [fixture.family, fixture.family] }), /duplicate classic family/);
});

test('classic v3: logical inspection rejects wrong source, plan, descriptor, members, modes and metadata', () => {
  const { classicManifestPath, classicPlanPath } = require('../tools/logical-classic-source');
  const { parseClassicEntry, encodeClassicEntry } = requireCtm('./lib/classic-script-asset');
  const { sha256 } = require('../tools/split-file/browser-common');
  const source = 'var value = "é";\nfunction read() { return value; }\nvalue += "😀";\n';
  const run = mutate => {
    const fixture = classicFixture(source, { target: 3 });
    const override = mutate(fixture) || {};
    assert.throws(() => classicRead(fixture, override), /^.*BC-/);
  };
  run(fixture => { fixture.current.delete(fixture.manifest.sourceMembers[0]); });
  run(fixture => { const file = fixture.manifest.sourceMembers[0]; fixture.current.set(file, fixture.current.get(file).replace('"é"', '"e"')); });
  run(fixture => { const file = fixture.manifest.sourceMembers[0]; fixture.current.set(file, fixture.current.get(file).replace('v3', 'v4')); });
  run(fixture => { fixture.current.set(fixture.entry, fixture.current.get(fixture.entry) + 'var injected = 1;\n'); });
  run(fixture => { fixture.current.delete(classicManifestPath(fixture.entry)); });
  run(fixture => { fixture.current.set(classicManifestPath(fixture.entry), '{}\n'); });
  run(fixture => { const file = classicManifestPath(fixture.entry); fixture.current.set(file, fixture.current.get(file) + ' '); });
  run(fixture => { fixture.current.delete(classicPlanPath(fixture.entry)); });
  run(fixture => { const file = classicPlanPath(fixture.entry); fixture.current.set(file, fixture.current.get(file) + ' '); });
  run(fixture => ({ plan: { ...fixture.planned, target: 4 } }));
  run(fixture => ({ manifest: { ...fixture.manifest, entryRole: 'physical' } }));
  run(fixture => ({ manifest: { ...fixture.manifest, sourceMembers: [...fixture.manifest.sourceMembers].reverse() } }));
  for (const info of [{ mode: 0o755 }, { mode: 0o644, symlink: true }, { mode: 0o644, type: 'directory' }]) {
    run(fixture => { const file = fixture.manifest.sourceMembers[0]; fixture.current.set(file, { data: fixture.current.get(file), ...info }); });
  }
  run(fixture => { fixture.current.set(fixture.manifest.sourceMembers[0], Buffer.from([0xff])); });
  for (const alter of [
    descriptor => { descriptor.members[0].mode = '100755'; },
    descriptor => { descriptor.members[0].originalRange[1] += 1; },
    descriptor => { descriptor.members[0].sha256 = '0'.repeat(64); },
    descriptor => { descriptor.sourceSha256 = '0'.repeat(64); },
  ]) {
    run(fixture => {
      const descriptor = parseClassicEntry(Buffer.from(fixture.current.get(fixture.entry)));
      alter(descriptor);
 // Malformed schema is deliberately written as raw descriptor data, without bypassing the producer.
      const text = `// @split-classic-entry v3 served-classic-program\n// ${JSON.stringify(descriptor)}\n`;
      fixture.current.set(fixture.entry, text);
      fixture.manifest.descriptorSha256 = sha256(text);
      fixture.current.set(classicManifestPath(fixture.entry), `${JSON.stringify(fixture.manifest, null, 2)}\n`);
    });
  }
  run(fixture => {
    const descriptor = parseClassicEntry(Buffer.from(fixture.current.get(fixture.entry)));
    descriptor.members.reverse();
    fixture.current.set(fixture.entry, `// @split-classic-entry v3 served-classic-program\n// ${JSON.stringify(descriptor)}\n`);
  });
  const intact = classicFixture(source);
  assert.equal(classicRead(intact, { read: file => ({ data: intact.current.get(file), mode: 0o644, type: 'file' }) }), source);
  assert.ok(encodeClassicEntry(parseClassicEntry(Buffer.from(intact.current.get(intact.entry)))).equals(Buffer.from(intact.current.get(intact.entry))));
});

test('classic v3: numbering aliases refuse before any aliased physical member read', () => {
  const { classicManifestPath, classicPlanPath } = require('../tools/logical-classic-source');
  const { parseClassicEntry } = requireCtm('./lib/classic-script-asset');
  const { sha256 } = require('../tools/split-file/browser-common');
  for (const id of ['1', '001', '0001', '+1', '1e0', '01 ']) {
    const fixture = classicFixture('function first() { return 1; }\nfunction second() { return 2; }\n', { target: 3 });
    const descriptor = parseClassicEntry(Buffer.from(fixture.current.get(fixture.entry)));
    const original = descriptor.members[0].file;
    const alias = `${fixture.planned.layout.dir}/parts/${id}.js`;
    const aliasUrl = `${descriptor.entryUrl.slice(0, -3)}/parts/${id}.js`;
    descriptor.members[0].file = alias;
    descriptor.members[0].url = aliasUrl;
    fixture.planned.chunks[0].id = id;
    fixture.planned.chunks[0].file = alias;
    fixture.manifest.sourceMembers[0] = alias;
    fixture.manifest.files[1] = alias;
    fixture.current.set(alias, fixture.current.get(original));
    fixture.current.delete(original);
    const planBytes = `${JSON.stringify(sortValue(fixture.planned), null, 2)}\n`;
    fixture.current.set(classicPlanPath(fixture.entry), planBytes);
    fixture.manifest.planSha256 = sha256(planBytes);
    const descriptorBytes = `// @split-classic-entry v3 served-classic-program\n// ${JSON.stringify(descriptor)}\n`;
    fixture.current.set(fixture.entry, descriptorBytes);
    fixture.manifest.descriptorSha256 = sha256(descriptorBytes);
    fixture.current.set(classicManifestPath(fixture.entry), `${JSON.stringify(fixture.manifest, null, 2)}\n`);
    const reads = [];
    assert.throws(() => classicRead(fixture, { read: file => {
      reads.push(file);
      return fixture.current.get(file);
    } }), error => /^BC-/.test(error.code));
    assert.equal(reads.includes(alias), false, 'a numerically equivalent id cannot authorize a noncanonical member path');
  }
});

test('classic v3: actual captured backing response preserves hoisting, TDZ, globals, side effects and checkpoints', async () => {
  const vm = require('node:vm');
  const source = [
    'var events = [];',
    'events.push(typeof later, before);',
    'events.push(later());',
    'try { events.push(secret); } catch (error) { events.push(error.name); }',
    'var before = 7;',
    'let secret = 9;',
    'const frozen = Object.freeze({ value: sideEffect() });',
    'function later() { return "hoisted"; }',
    'bareCrossFile = secret + before;',
    'events.push(frozen.value, document.currentScript.src);',
    'Promise.resolve().then(function checkpoint() { events.push("microtask", bareCrossFile); });',
    'events.push("end");',
    'globalThis.finalState = [before, secret, bareCrossFile, Object.isFrozen(frozen)];',
  ].join('\n') + '\n';
  const fixture = classicFixture(source, { target: 4 });
  const capture = await classicCapture(fixture);
  assert.equal(capture.role, 'served-classic-program');
  assert.deepEqual(capture.data, Buffer.from(source));
  assert.deepEqual(capture.bootEntry, capture.data);
  assert.equal(fixture.manifest.entryRole, 'served-classic-program');
  assert.deepEqual(fixture.manifest.sourceMembers, fixture.planned.chunks.map(chunk => chunk.file));
  const filename = 'https://fixture.test/js/classic.js';
  const evaluate = text => {
    let calls = 0;
    const context = vm.createContext({ sideEffect: () => ++calls, document: { currentScript: { src: filename } } });
    new vm.Script(text, { filename }).runInContext(context);
    assert.equal(calls, 1);
    assert.equal(context.secret, undefined, 'lexical global remains outside the global object');
    assert.equal(new vm.Script('secret', { filename: 'https://fixture.test/observer.js' }).runInContext(context), 9);
    const property = Object.getOwnPropertyDescriptor(context, 'later');
    assert.equal(typeof property.value, 'function');
    assert.equal(property.writable, true);
    assert.equal(property.enumerable, true);
    return context;
  };
 // Only an actual served response has this runtime origin. The descriptor is never evaluated.
  const original = evaluate(source), served = evaluate(capture.data.toString('utf8'));
  assert.deepEqual(Array.from(served.events), ['function', undefined, 'hoisted', 'ReferenceError', 1, filename, 'end']);
  assert.deepEqual(Array.from(served.finalState), [7, 9, 16, true]);
  assert.deepEqual(Array.from(served.events), Array.from(original.events));
  await Promise.resolve();
  assert.deepEqual(Array.from(served.events).slice(-2), ['microtask', 16]);
  assert.deepEqual(Array.from(served.events), Array.from(original.events));
  const wrong = vm.createContext({ sideEffect: () => 1, document: { currentScript: { src: filename } } });
  assert.throws(() => {
    for (const file of fixture.manifest.sourceMembers) new vm.Script(fixture.current.get(file), { filename: file }).runInContext(wrong);
  }, /(?:later|before) is not defined/, 'separately executed members lose the original declaration-instantiation boundary');
  const wrapped = vm.createContext({ sideEffect: () => 1, document: { currentScript: { src: filename } } });
  new vm.Script(`(function () {\n${capture.data}\n})();`, { filename: 'https://fixture.test/wrong-wrapper.js' }).runInContext(wrapped);
  assert.equal(wrapped.later, undefined, 'an IIFE loses the authored global function binding');
  assert.throws(() => new vm.Script('secret', { filename: 'https://fixture.test/observer.js' }).runInContext(wrapped), /secret is not defined/);
});

test('classic v3: all function offsets, exact bytes, AST paths and own metrics form a bijection', () => {
  const { functionsIn } = require('../tools/split-file/browser-provenance');
  const { sha256 } = require('../tools/split-file/browser-common');
  const source = 'var make = function outer() {\n  return [1].map(value => value + 1);\n};\n'
    + 'var left = () => 1;\nvar right = () => 2;\n'
    + 'function same() { return 1; }\nfunction same() { return 2; }\n'
    + 'class Thing { method() { return () => "é"; } }\n';
  const fixture = classicFixture(source, { target: 4 });
  const originals = functionsIn(source), origins = fixture.manifest.functionOrigins;
  assert.equal(origins.length, originals.length);
  assert.equal(new Set(origins.map(origin => origin.fromKey)).size, originals.length);
  assert.equal(new Set(origins.map(origin => origin.toKey)).size, originals.length);
  for (const original of originals) {
    const origin = origins.find(row => row.fromKey === `${fixture.entry}::${original.keyName}`);
    const text = fixture.current.get(origin.file);
    const physical = functionsIn(text).find(fn => `${origin.file}::${fn.keyName}` === origin.toKey);
    assert.deepEqual(origin.sourceOrigin.originalRange, [original.node.start, original.node.end]);
    assert.equal(origin.sourceOrigin.astPath, original.astPath);
    assert.equal(origin.physical.astPath, physical.astPath);
    assert.equal(origin.physical.line, physical.line);
    assert.equal(origin.physical.own, original.own);
    assert.equal(origin.physical.total, original.total);
    const raw = source.slice(original.node.start, original.node.end);
    assert.equal(text.slice(physical.node.start, physical.node.end), raw);
    assert.equal(origin.sourceOrigin.rawFunctionSha256, sha256(raw));
    assert.equal(origin.sourceOrigin.rawBodySha256, sha256(source.slice(original.node.body.start, original.node.body.end)));
  }
  assert.deepEqual(classicRelocations(fixture), { moves: [], retiredKeys: [], generated: [], refusals: [] });
});

test('classic v3: duplicate, missing, edited, added and forged function claims cannot earn a ceiling', () => {
  const { classicManifestPath } = require('../tools/logical-classic-source');
  const source = 'function value() { return 1; }\nfunction other() { return 2; }\n';
  const cases = [
    fixture => fixture.manifest.functionOrigins.pop(),
    fixture => fixture.manifest.functionOrigins.push(structuredClone(fixture.manifest.functionOrigins[0])),
    fixture => { fixture.manifest.functionOrigins[0].fromKey += '-forged'; },
    fixture => { fixture.manifest.functionOrigins[0].sourceOrigin.rawFunctionSha256 = '0'.repeat(64); },
    fixture => { fixture.manifest.functionOrigins[0].sourceOrigin.functionAstPath = '$.wrong'; },
    fixture => { fixture.manifest.functionOrigins[0].physical.own += 1; },
    fixture => { const file = fixture.manifest.sourceMembers[0]; fixture.current.set(file, fixture.current.get(file).replace('return 1', 'return 3')); },
    fixture => { const file = fixture.manifest.sourceMembers[0]; fixture.current.set(file, fixture.current.get(file) + '\nfunction extra() {}\n'); },
    fixture => { const file = fixture.manifest.sourceMembers[0]; fixture.current.set(file, fixture.current.get(file).replace('function value() { return 1; }', '')); },
  ];
  for (const alter of cases) {
    const fixture = classicFixture(source, { target: 3 });
    alter(fixture);
    fixture.current.set(classicManifestPath(fixture.entry), `${JSON.stringify(fixture.manifest, null, 2)}\n`);
    assert.ok(classicRelocations(fixture).refusals.length > 0);
    assert.throws(() => classicRead(fixture), /^.*BC-/);
  }
  const intact = classicFixture(source);
  assert.match(classicRelocations(intact, { baseline: { functions: { [`${intact.entry}::orphan`]: 210 } } }).refusals[0].detail, /orphan/);
});

test('classic v3: inherited 210/210/242 own-line debts move unchanged without wrappers or retired keys', () => {
  const { functionsIn } = require('../tools/split-file/browser-provenance');
  const debts = [['renderPermissions', 210], ['_renderShadowConfigPanel', 210], ['_wtRenderCard', 242]];
  const source = debts.map(([name, own]) => `function ${name}() {\n`
    + Array.from({ length: own - 2 }, () => '  counter += 1;').join('\n') + '\n}\n').join('');
  const fixture = classicFixture(source, { target: 220, cap: 260 });
  const baseline = { version: 1, functions: Object.fromEntries(debts.map(([name, ceiling]) => [`${fixture.entry}::${name}`, ceiling])) };
  const before = JSON.stringify(baseline);
  assert.deepEqual(functionsIn(source).map(fn => fn.own), [210, 210, 242]);
  const result = classicRelocations(fixture, { baseline });
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(result.retiredKeys, []);
  assert.deepEqual(result.generated, []);
  assert.equal(result.moves.length, 3);
  assert.deepEqual(result.moves.map(move => [move.oldOwn, move.newOwn, move.ceiling]), [[210, 210, 210], [210, 210, 210], [242, 242, 242]]);
  assert.equal(JSON.stringify(baseline), before);
  assert.ok(classicRelocations(fixture).refusals.every(row => /unbaselined/.test(row.detail)));
  const tooSmall = { functions: { ...baseline.functions, [`${fixture.entry}::renderPermissions`]: 209 } };
  assert.ok(classicRelocations(fixture, { baseline: tooSmall }).refusals.some(row => /grown/.test(row.detail)));
  const occupied = { functions: { ...baseline.functions, [result.moves[0].toKey]: 210 } };
  assert.ok(classicRelocations(fixture, { baseline: occupied }).refusals.some(row => /occupied/.test(row.detail)));
});

test('classic v3: canonical metadata catalog admits exactly one producer-created served owner', (t) => {
  const { readClassicOwner } = require('../tools/split-file/classic-metadata');
  const { classicManifestPath, classicPlanPath } = require('../tools/logical-classic-source');
  const fixture = classicDiskFixture(t);
  const manifestPath = classicManifestPath(fixture.entry), planPath = classicPlanPath(fixture.entry);
  const catalog = classicCatalog(fixture);
  assert.deepEqual(catalog.errors, []);
  assert.equal(catalog.owners.length, 1);
  assert.deepEqual(catalog.owners[0].value, fixture.manifest);
  assert.equal(catalog.owners[0].value.version, 3);
  assert.equal(catalog.owners[0].value.entryRole, 'served-classic-program');
  assert.equal(catalog.records.size, 0, 'classic owners have no v2 logical-body record');
  assert.deepEqual([...catalog.ambiguousEntries], []);
  assert.equal(catalog.claims.get(manifestPath).length, 1);
  const captured = readClassicOwner(fixture.entry, { root: fixture.root });
  assert.equal(captured.source, fixture.source);
  assert.equal(captured.planPath, planPath);
  assert.deepEqual([...captured.captured.keys()].sort(), [...fixture.manifest.files, planPath, manifestPath].sort());
  for (const [file, text] of captured.captured) assert.equal(text, fixture.current.get(file));
});

test('classic v3: catalog rejects rebound noncanonical plans, changed members and forged owner claims', (t) => {
  const { classicManifestPath, classicPlanPath } = require('../tools/logical-classic-source');
  const { sha256 } = require('../tools/split-file/browser-common');
  const cases = [
    fixture => {
      const changed = structuredClone(fixture.planned);
      changed.statements[0].lines[0] += 1;
      const planBytes = `${JSON.stringify(sortValue(changed), null, 2)}\n`;
      writeClassicFixtureFile(fixture, classicPlanPath(fixture.entry), planBytes);
      fixture.manifest.planSha256 = sha256(planBytes);
      writeClassicFixtureFile(fixture, classicManifestPath(fixture.entry), `${JSON.stringify(fixture.manifest, null, 2)}\n`);
    },
    fixture => {
      const file = fixture.manifest.sourceMembers[0];
      writeClassicFixtureFile(fixture, file, fixture.current.get(file).replace('"é"', '"x"'));
    },
    fixture => {
      fixture.manifest.functionOrigins.push(structuredClone(fixture.manifest.functionOrigins[0]));
      writeClassicFixtureFile(fixture, classicManifestPath(fixture.entry), `${JSON.stringify(fixture.manifest, null, 2)}\n`);
    },
    fixture => {
      fixture.manifest.entryRole = 'physical';
      writeClassicFixtureFile(fixture, classicManifestPath(fixture.entry), `${JSON.stringify(fixture.manifest, null, 2)}\n`);
    },
  ];
  for (const alter of cases) {
    const fixture = classicDiskFixture(t);
    alter(fixture);
    const catalog = classicCatalog(fixture);
    assert.ok(catalog.errors.length > 0);
    assert.equal(catalog.claims.size, 0, 'failed source/provenance proof must grant no canonical owner claim');
  }
  const duplicate = classicDiskFixture(t);
  writeClassicFixtureFile(duplicate, 'lint/split-manifests/duplicate.json', duplicate.current.get(classicManifestPath(duplicate.entry)));
  const catalog = classicCatalog(duplicate);
  assert.ok(catalog.errors.some(error => /duplicate owner/.test(error)));
  assert.equal(catalog.ambiguousEntries.has(duplicate.entry), true);
  assert.equal(catalog.claims.size, 0);
});

test('classic v3: readClassicPlan captures exact raw bytes and refuses invalid UTF8, JSON, modes and symlinks', (t) => {
  const { readClassicPlan } = require('../tools/split-file/classic-operations');
  const { classicPlanPath } = require('../tools/logical-classic-source');
  const { sha256 } = require('../tools/split-file/browser-common');
  const fixture = classicDiskFixture(t);
  const planPath = classicPlanPath(fixture.entry);
  const canonical = readClassicPlan(planPath, { cwd: fixture.root });
  assert.deepEqual(canonical.plan, fixture.planned);
  assert.deepEqual(canonical.planBytes, Buffer.from(fixture.family.planBytes));
  assert.equal(canonical.planSha256, fixture.family.planSha256);
  const raw = Buffer.from('\n' + fixture.family.planBytes);
  writeClassicFixtureFile(fixture, planPath, raw);
  const captured = readClassicPlan(planPath, { cwd: fixture.root });
  assert.deepEqual(captured.plan, fixture.planned);
  assert.deepEqual(captured.planBytes, raw, 'capture cannot silently canonicalize raw plan bytes');
  assert.equal(captured.planSha256, sha256(raw));
  assert.notEqual(captured.planSha256, canonical.planSha256);
  captured.planBytes.fill(0);
  assert.deepEqual(readClassicPlan(planPath, { cwd: fixture.root }).planBytes, raw);
  for (const bytes of [Buffer.from([0x7b, 0xff, 0x7d]), Buffer.from('{"version":3')]) {
    writeClassicFixtureFile(fixture, planPath, bytes);
    assert.throws(() => readClassicPlan(planPath, { cwd: fixture.root }), error => error.code === 'BC-SOURCE');
  }
  writeClassicFixtureFile(fixture, planPath, fixture.family.planBytes);
  fs.chmodSync(path.join(fixture.root, planPath), 0o755);
  assert.throws(() => readClassicPlan(planPath, { cwd: fixture.root }), /regular100644/);
  fs.chmodSync(path.join(fixture.root, planPath), 0o644);
  const sibling = path.posix.join(path.posix.dirname(planPath), 'captured-plan.json');
  writeClassicFixtureFile(fixture, sibling, fixture.family.planBytes);
  fs.rmSync(path.join(fixture.root, planPath));
  fs.symlinkSync(path.join(fixture.root, sibling), path.join(fixture.root, planPath));
  assert.throws(() => readClassicPlan(planPath, { cwd: fixture.root }), /symlink/);
  fs.symlinkSync(path.join(fixture.root, 'lint'), path.join(fixture.root, 'alias'), 'dir');
  const throughAlias = path.posix.join('alias', 'split-plans', path.posix.basename(planPath));
  assert.throws(() => readClassicPlan(throughAlias, { cwd: fixture.root }), /symlink/);
});

test('classic v3: apply flags refuse before source mutation and positions cannot write a sidecar', (t) => {
  const { runApply } = require('../tools/split-file/classic-operations');
  const { classicPlanPath } = require('../tools/logical-classic-source');
  const { writePositions, positionsPathFor } = require('../tools/logical-source');
  for (const [flag, message] of [
    ['--unknown-classic-flag', /unknown classic apply argument/],
    ['--retarget-tests', /automatic logical-text retargeting is unsupported/],
  ]) {
    const fixture = classicDiskFixture(t);
    writeClassicFixtureFile(fixture, fixture.entry, fixture.source);
    const before = new Map([...fixture.current].map(([file]) => [file, fs.readFileSync(path.join(fixture.root, file))]));
    assert.throws(() => runApply(['--plan', classicPlanPath(fixture.entry), flag], { cwd: fixture.root }), message);
    for (const [file, bytes] of before) assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes, file);
    assert.equal(fs.readFileSync(path.join(fixture.root, fixture.entry), 'utf8'), fixture.source);
  }
  const fixture = classicDiskFixture(t);
  const sidecar = positionsPathFor(fixture.entry, { root: fixture.root });
  assert.equal(fs.existsSync(path.join(fixture.root, sidecar)), false);
  assert.throws(() => writePositions(fixture.entry, { root: fixture.root }), /BC-POSITIONS/);
  assert.equal(fs.existsSync(path.join(fixture.root, sidecar)), false);
  assert.equal(fs.existsSync(path.join(fixture.root, 'lint', 'split-positions')), false);
  for (const [file, text] of fixture.current) assert.equal(fs.readFileSync(path.join(fixture.root, file), 'utf8'), text);
});

test('classic v3: declared raw read edges expand to the full strict cohort without logicalReads records', (t) => {
  const { expandLogicalReadEdges } = require('../tools/test-impact-graph-logical');
  const { classicManifestPath, classicPlanPath } = require('../tools/logical-classic-source');
  const fixture = classicDiskFixture(t, undefined, { target: 3 });
  const graph = classicDeclaredGraph(fixture.entry);
  const expanded = expandLogicalReadEdges(graph, [], {}, fixture.root);
  assert.equal(expanded, graph);
  const inputs = new Set([...fixture.manifest.files, classicPlanPath(fixture.entry), classicManifestPath(fixture.entry)]);
  const { browserHeaderHasLogicalCoverage } = require('../tools/split-file/ledgers-browser-pins');
  assert.equal(browserHeaderHasLogicalCoverage({ manifest: fixture.manifest }, 'tests/first.test.js',
    '// @test-inputs: ../public/js/classic.js\nforwardedReader();\n'), true,
  'the declared entry already binds all physical members and both metadata files without a directory token');
  for (const reader of ['tests/first.test.js', 'tests/second.test.js']) assert.deepEqual(graph.readEdges.get(reader), inputs);
  for (const file of inputs) assert.deepEqual(graph.readReverse.get(file), new Set(['tests/first.test.js', 'tests/second.test.js']));
  assert.deepEqual(Object.keys(graph).sort(), ['readEdges', 'readReverse'], 'source reads must not create executable import edges');
  const ordinary = 'public/js/ordinary.js';
  for (const text of [
    'var marker = "// @split-classic-entry v3 served-classic-program";\n',
    '// authored preface\n// @split-classic-entry v3 served-classic-program\nvar ordinary = 1;\n',
  ]) {
    writeClassicFixtureFile(fixture, ordinary, text);
    const plain = classicDeclaredGraph(ordinary);
    expandLogicalReadEdges(plain, [], {}, fixture.root);
    assert.deepEqual([...plain.readReverse.keys()], [ordinary]);
    for (const edges of plain.readEdges.values()) assert.deepEqual(edges, new Set([ordinary]));
  }
});

test('classic v3: declared graph expansion refuses missing or stale metadata and payloads', (t) => {
  const { expandLogicalReadEdges } = require('../tools/test-impact-graph-logical');
  const { classicManifestPath, classicPlanPath } = require('../tools/logical-classic-source');
  const cases = [
    fixture => fs.rmSync(path.join(fixture.root, classicPlanPath(fixture.entry))),
    fixture => fs.rmSync(path.join(fixture.root, classicManifestPath(fixture.entry))),
    fixture => fs.rmSync(path.join(fixture.root, fixture.manifest.sourceMembers[0])),
    fixture => writeClassicFixtureFile(fixture, classicPlanPath(fixture.entry), fixture.family.planBytes + ' '),
    fixture => {
      const file = fixture.manifest.sourceMembers[0];
      writeClassicFixtureFile(fixture, file, fixture.current.get(file).replace('"é"', '"x"'));
    },
    fixture => {
      fixture.manifest.entryRole = 'physical';
      writeClassicFixtureFile(fixture, classicManifestPath(fixture.entry), `${JSON.stringify(fixture.manifest, null, 2)}\n`);
    },
    fixture => writeClassicFixtureFile(fixture, fixture.entry, fixture.current.get(fixture.entry).replace('v3', 'v999')),
  ];
  for (const alter of cases) {
    const fixture = classicDiskFixture(t);
    alter(fixture);
    assert.throws(() => expandLogicalReadEdges(classicDeclaredGraph(fixture.entry), [], {}, fixture.root));
  }
});

test('classic v3 ownership provenance preserves distinct timer occurrences before shared policy transfer', () => {
  const { classicOwnershipMoves } = require('../tools/split-file/classic-ledgers');
  const scanner = require('../tools/stabilization-lint');
  const source = 'function first() {\n  setTimeout(function tickFirst() {}, 1000);\n}\n'
    + 'function second() {\n  setTimeout(function tickSecond() {}, 2000);\n}\n';
  const fixture = classicFixture(source, { target: 5 });
  assert.equal(fixture.planned.chunks.length, 2);
  const context = { entry: fixture.entry, originalSource: source, plan: fixture.planned,
    root: ROOT, writeRoot: ROOT, manifest: fixture.manifest, emitted: fixture.read };
  const moves = classicOwnershipMoves(context);
  const before = scanner.scanSourceFile(source, fixture.entry);
  const destination = fixture.planned.chunks.map(chunk => scanner.scanSourceFile(fixture.read(chunk.file), chunk.file));
  const original = ordinal => before.find(row => row.locator.endsWith(`setTimeout#${ordinal}`));
  assert.equal(moves.size, 2);
  assert.equal(new Set(moves.values()).size, 2);
  assert.equal(moves.get(original(1).fingerprint), destination[0][0].fingerprint);
  assert.equal(moves.get(original(2).fingerprint), destination[1][0].fingerprint,
    'a custom second-site policy maps to its own physical site, never the first-kind row');
  assert.notEqual(moves.get(original(1).fingerprint), moves.get(original(2).fingerprint));
  const { classicOwnershipOrigins } = require('../tools/split-file/classic-ledgers');
  const mapped = classicOwnershipOrigins(context);
  assert.throws(() => classicOwnershipOrigins({ ...context, entry: 'public/js/foreign.js' }), /BC-OWNERSHIP/);
  assert.throws(() => classicOwnershipOrigins({ ...context, root: undefined }), /explicit.*roots/);
  assert.throws(() => classicOwnershipOrigins({ ...context, writeRoot: 'relative' }), /explicit.*roots/);
  assert.deepEqual(mapped.get(moves.get(original(1).fingerprint)), original(1));
  assert.deepEqual(mapped.get(moves.get(original(2).fingerprint)), original(2), 'shared policy resolution receives this exact original row');
  const repeated = classicFixture('function first() {\n  session._attention = 1;\n}\nfunction second() {\n  session._attention = 2;\n}\n', {
    entry: 'packages/ctm/public/js/app/attention-fixture.js', target: 5,
  });
  const repeatedContext = { entry: repeated.entry, originalSource: repeated.source, plan: repeated.planned,
    root: ROOT, writeRoot: ROOT, manifest: repeated.manifest, emitted: repeated.read };
  const stable = scanner.scanSourceFile(repeated.source, repeated.entry).find(row => row.kind === 'client-session-field');
  assert.ok(stable);
  assert.equal(repeated.manifest.sourceMembers.length, 2);
  assert.deepEqual(classicOwnershipOrigins(repeatedContext).get(stable.fingerprint), stable,
    'the same globally identified field in two byte-proved members keeps its exact original authority row');

  const member = fixture.manifest.sourceMembers[1];
  const intact = fixture.current.get(member);
  fixture.current.set(member, intact.replace('setTimeout', 'setInterval'));
  assert.throws(() => classicOwnershipMoves(context), /BC-/, 'classification cannot change beneath the source proof');
  fixture.current.set(member, intact);
  assert.throws(() => classicOwnershipMoves({ ...context, originalSource: source + 'setTimeout(function extra() {}, 1);\n' }),
    /BC-/, 'an unbound original cannot authorize a policy relocation');
});

test('classic apply and verification use the same canonical cohort order for reversed plan arguments', t => {
  const { runApply, verifyClassicBatch } = require('../tools/split-file/classic-operations');
  const { classicPlanPath } = require('../tools/logical-classic-source');
  const fixtures = [
    classicFixture('function alpha() { return 1; }\n', { entry: 'public/js/alpha.js' }),
    classicFixture('function omega() { return 2; }\n', { entry: 'public/js/omega.js' }),
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-cohort-order-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const fixture of fixtures) {
    for (const [file, bytes] of [[fixture.entry, fixture.source],
      [classicPlanPath(fixture.entry), fixture.current.get(classicPlanPath(fixture.entry))]]) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
    }
  }
  const result = runApply([...fixtures].reverse().flatMap(row => ['--plan', classicPlanPath(row.entry)]), { cwd: root });
  assert.deepEqual(result.families.map(row => row.plan.entry), fixtures.map(row => row.entry),
    'the ledger caller receives canonical ordering, independent of CLI argument or Git change order');
  const read = file => fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), 'utf8') : null;
  for (const fixture of fixtures) for (const [file, expected] of fixture.current) {
    assert.equal(read(file), expected, 'canonical ordering changes no emitted or plan bytes');
  }
  const verified = verifyClassicBatch({ families: [...result.families].reverse(), root, tree: read,
    baseTree: file => fixtures.find(row => row.entry === file)?.source
      ?? (file === 'lint/function-size-baseline.json' ? '{"functions":{}}' : null) });
  assert.equal(verified.ok, true, verified.lines.join('\n'));
  assert.deepEqual(verified.logicalChecks.map(row => row.entry), fixtures.map(row => row.entry),
    'verification replays companions in the same order as apply');
});

// One member edit, then the supported re-pin command. Red first -- the edit alone leaves BOTH
// split checks failing and no documented verb can re-pin it -- then `repin` re-derives the descriptor
// and both root mirrors, and both checks go green. Everything happens in a throwaway git repo under
// os.tmpdir(): nothing in the checkout is written.
test('classic v3 repin re-pins one cohort after a member edit and leaves the split checks green', t => {
  const { sha256 } = require('../tools/split-file/browser-common');
  const LEDGER_LINT = binScript('split-ledger-lint.js', ROOT);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-repin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const identity = { GIT_AUTHOR_NAME: 'repin', GIT_AUTHOR_EMAIL: 'repin@example.invalid',
    GIT_COMMITTER_NAME: 'repin', GIT_COMMITTER_EMAIL: 'repin@example.invalid' };
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...identity } });
  const ledgerLint = () => spawnSync(process.execPath, [LEDGER_LINT, '--root', '.'], { cwd: root, encoding: 'utf8' });
  const entry = `${CTM_DIR}/public/js/app/counter.js`;
  const member = `${entry.slice(0, -3)}/parts/01.js`;
  const planPath = path.join('lint', 'split-plans', `${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`);
  const manifestPath = path.join('lint', 'split-manifests', `${entry.replaceAll('/', '-')}.json`);
  const program = 'var count = 0;\nfunction increment() {\n  count += 1;\n  return count;\n}\n'
    + 'function decrement() {\n  count -= 1;\n  return count;\n}\nwindow.counter = { increment, decrement };\n';
  fs.mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
  fs.writeFileSync(path.join(root, entry), program);
  assert.equal(git('init', '-q', '.').status, 0, 'scratch repo');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-qm', 'original program').status, 0);

  assert.equal(runCli(['plan', entry, '--kind', 'browser-classic', '--target', '6', '--cap', '12'], root).status, 0);
  assert.equal(runCli(['apply', '--plan', planPath], root).status, 0);
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-qm', 'split cohort').status, 0);
  const pinned = JSON.parse(fs.readFileSync(path.join(root, planPath), 'utf8')).sourceSha256;

 // (b) red first: ONE member payload edit invalidates the pin.
  fs.writeFileSync(path.join(root, member),
    fs.readFileSync(path.join(root, member), 'utf8').replace('var count = 0;', 'var count = 1;'));
  const redLedger = ledgerLint();
  assert.equal(redLedger.status, 1, redLedger.stdout + redLedger.stderr);
  assert.match(redLedger.stderr, /changed member payload .*parts\/01\.js/);
  const redVerify = runCli(['verify', '--tree', '.', '--original-rev', 'HEAD', '--plan', planPath], root);
  assert.notEqual(redVerify.status, 0, 'the edit alone leaves verify red');
 // The family is bound to the program of the TREE UNDER TEST, so the edited member makes the
 // tree's program stop hashing to the pin and the source bind refuses first. The payload-level verdict
 // is still exercised above by the ledger lint, which reads the members through the manifest.
  assert.match(`${redVerify.stdout}${redVerify.stderr}`, /BC-SOURCE: unbound original/);
 // The planning verb refuses the same edit, so it is not a re-pin route either.
  assert.equal(runCli(['plan', entry, '--kind', 'browser-classic', '--target', '6', '--cap', '12'], root).status, 3);

 // (a) the supported command re-derives descriptor + manifest + plan, generated rather than hand-written.
  const repin = runCli(['repin', entry], root);
  assert.equal(repin.status, 0, repin.stdout + repin.stderr);
  assert.match(repin.stdout, new RegExp(`^repin: ${CTM_DIR_RE}/public/js/app/counter\\.js members=\\d+ sourceSha256 [0-9a-f]{64} -> [0-9a-f]{64}$`, 'm'));
  const repinned = JSON.parse(fs.readFileSync(path.join(root, planPath), 'utf8')).sourceSha256;
  assert.notEqual(repinned, pinned, 'the pin moves to the edited program');
  const descriptor = JSON.parse(fs.readFileSync(path.join(root, entry), 'utf8').split('\n')[1].slice(3));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, manifestPath), 'utf8'));
  assert.equal(descriptor.sourceSha256, repinned, 'descriptor mirrors the new pin');
  assert.equal(manifest.originalSha256, repinned, 'manifest mirrors the new pin');
  assert.equal(manifest.planSha256, sha256(fs.readFileSync(path.join(root, planPath), 'utf8')), 'manifest binds the new plan bytes');
  assert.equal(manifest.descriptorSha256, sha256(fs.readFileSync(path.join(root, entry), 'utf8')));

 // Both split checks are green at the re-pinned revision.
  assert.equal(ledgerLint().status, 0, 'split-ledger-lint green after repin');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-qm', 'repin').status, 0);
  const greenVerify = runCli(['verify', '--tree', '.', '--original-rev', 'HEAD', '--plan', planPath], root);
  assert.equal(greenVerify.status, 0, greenVerify.stdout + greenVerify.stderr);

 // A cohort that already matches its pin is left alone: the second run is a byte-for-byte no-op.
  const snapshot = () => [...manifest.files, path.join('lint', 'split-manifests', path.basename(manifestPath))]
    .map(file => fs.readFileSync(path.join(root, file), 'utf8'));
  const before = snapshot();
  const again = runCli(['repin', entry], root);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /already canonical/);
  assert.deepEqual(snapshot(), before, 'repin never rewrites an untouched cohort');
});

test('shared ownership foundation receives whole-module flag occurrences from the exact physical root', () => {
  const scanner = require('../tools/stabilization-lint');
  const raw = require('../tools/flag-lint');
  const file = 'bin/ownership-occurrences.js';
  const accessorModule = path.relative(path.dirname(path.join(ROOT, file)),
    path.join(ROOT, CTM_DIR, 'lib', 'env-flags'));
  const source = `const { strFlag: read } = require(${JSON.stringify(accessorModule)});\n`
    + "function first() { return read('CTM_FAMILY_SCOPE', '') || process.env.MEMDA_NOTARIZED_NODE; }\n"
    + "function second() { return read('CTM_FAMILY_SCOPE', '') || process.env.MEMDA_NOTARIZED_NODE; }\n";
  const sites = scanner.scanFeatureFlagOccurrences(source, file, { repoRoot: ROOT });
  assert.equal(sites.length, 4, 'both raw and typed channels preserve each real occurrence');
  assert.equal(new Set(sites.map(row => row.fingerprint)).size, 2, 'equal global identities keep their canonical policy key');
  assert.deepEqual(sites.map(row => row.channel), ['typed-accessor', 'raw-env', 'typed-accessor', 'raw-env']);
  assert.deepEqual(sites.map(row => source.slice(row.start, row.end)), [
    "'CTM_FAMILY_SCOPE'", 'process.env.MEMDA_NOTARIZED_NODE',
    "'CTM_FAMILY_SCOPE'", 'process.env.MEMDA_NOTARIZED_NODE',
  ]);
  assert.deepEqual(raw.scanFlagReads(source), ['MEMDA_NOTARIZED_NODE'], 'raw hygiene keeps its original set semantics');
  const shadowed = source.replace('function second()', 'function second(read)');
  assert.equal(scanner.scanFeatureFlagOccurrences(shadowed, file, { repoRoot: ROOT })
    .filter(row => row.channel === 'typed-accessor').length, 1, 'complete lexical scope refuses a shadowed accessor');
  assert.equal(scanner.scanFeatureFlagOccurrences(source, file, { repoRoot: null })
    .filter(row => row.channel === 'typed-accessor').length, 0, 'a missing physical module proof cannot attest an accessor');
  assert.throws(() => scanner.scanFeatureFlagOccurrences(source.slice(0, -4), file, { repoRoot: ROOT }),
    error => error.code === 'ACCESSOR_SCAN_UNPROVEN', 'an unparsable statement fragment cannot authorize policy retirement');
});

test('classic v3 shared ownership writer transfers each exact policy and refuses conflicting known targets before mutation', t => {
  const { applyOwnershipRegistry } = require('../tools/split-file/ledgers-ownership');
  const { classicOwnershipOrigins } = require('../tools/split-file/classic-ledgers');
  const scanner = require('../tools/stabilization-lint');
  const source = 'function first() {\n  session._attention = 1;\n  setTimeout(function one() {}, 1000);\n}\n'
    + 'function second() {\n  session._attention = 2;\n  setTimeout(function two() {}, 2000);\n}\n';
  const fixture = classicDiskFixture(t, source, {
    entry: 'packages/ctm/public/js/app/policy-fixture.js', target: 6,
  });
  assert.equal(fixture.manifest.sourceMembers.length, 2);
  const context = { entry: fixture.entry, originalSource: source, plan: fixture.planned,
    kind: 'browser-classic', root: ROOT, writeRoot: fixture.root, manifest: fixture.manifest,
    layoutDir: fixture.planned.layout.dir, files: fixture.manifest.files, emitted: fixture.read };
  const originals = scanner.scanSourceFile(source, fixture.entry, { repoRoot: ROOT });
  const rows = originals.map((row, index) => ({ fingerprint: row.fingerprint, kind: row.kind,
    locator: row.locator, capabilityId: `cap-${index}`,
    refactorRequirement: `RR-${index}`, authority: `owner-${index}`, contractScenarios: [`contract-${index}`],
    transition: { mode: 'consolidate', target: `shared/site-${index}.js`, evidence: `exact site ${index}` } }));
  const origins = classicOwnershipOrigins(context);
  const destinations = scanner.discoverRepositorySurfaces(fixture.root);
  assert.equal(destinations.length, 3, 'two distinct timer sites and one repeated global field');
  const expected = destinations.map(row => {
    const prior = rows.find(item => item.fingerprint === origins.get(row.fingerprint).fingerprint);
    return { fingerprint: row.fingerprint, kind: row.kind, locator: row.locator,
      capabilityId: prior.capabilityId, refactorRequirement: prior.refactorRequirement, authority: prior.authority,
      contractScenarios: prior.contractScenarios, transition: prior.transition };
  }).sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  const run = registry => {
    const raw = JSON.stringify(registry), parsed = { raw, value: JSON.parse(raw) }, writes = [];
    const current = { ...context, manual: [], failures: [],
      readJson: file => { assert.equal(file, 'release/ownership-registry.json'); return parsed; },
      writeJson: (file, value) => writes.push({ file, value: structuredClone(value) }) };
    applyOwnershipRegistry(current);
    return { ...current, parsed, writes };
  };
  const initial = { schemaVersion: 1, families: [], registrations: rows };
  const moved = run(initial);
  assert.deepEqual(moved.manual, []);
  assert.deepEqual(moved.failures, []);
  assert.equal(moved.writes.length, 1);
  assert.deepEqual(moved.writes[0].value.registrations, expected,
    'all original site-specific authority, scenarios, transition target and evidence survive');
  assert.notEqual(expected.filter(row => row.kind === 'recovery-timer')[0].authority,
    expected.filter(row => row.kind === 'recovery-timer')[1].authority);
  assert.deepEqual(run(moved.writes[0].value).writes, [], 'a completed relocation is idempotent');
  const known = expected.find(row => row.kind === 'recovery-timer');
  const same = run({ ...initial, registrations: [...rows, known] });
  assert.deepEqual(same.failures, []);
  assert.deepEqual(same.writes[0].value.registrations, expected, 'an exact pre-existing target is preserved');
  const conflict = { ...initial, registrations: [...rows, { ...known,
    transition: { ...known.transition, evidence: 'different destination authority' } }] };
  const rejected = run(conflict);
  assert.ok(rejected.failures.some(row => /known destination policy differs/.test(row.verdict)));
  assert.equal(rejected.writes.length, 0);
  assert.deepEqual(rejected.parsed.value, conflict, 'refusal precedes every row or family-key reduction');
});

test('classic v3 client analysis keeps one served program, exact physical diagnostics and unrelated source visibility', t => {
  const { clientAnalysisSources, classicPhysicalLocation } = require('../tools/split-file/browser-consumer-roles');
  const fixture = classicDiskFixture(t, 'var first = 1;\nfunction second() { return first; }\n', { target: 3 });
  assert.equal(fixture.manifest.sourceMembers.length, 2);
  const ordinary = 'public/js/ordinary.js';
  const unclaimed = 'public/js/classic/parts/unclaimed.js';
  writeClassicFixtureFile(fixture, ordinary, 'var ordinary = true;\n');
  writeClassicFixtureFile(fixture, unclaimed, 'unclaimedGlobal();\n');
  const files = [...fixture.manifest.files, ordinary, unclaimed].map(file => path.join(fixture.root, file));
  const options = { projectRoot: fixture.root, scriptOrder: [{ src: 'js/classic.js', index: 17 }], files };
  const inputs = clientAnalysisSources(options);
  assert.deepEqual(inputs.map(row => row.file), [fixture.entry, ordinary, unclaimed].map(file => path.join(fixture.root, file)));
  assert.equal(inputs[0].code, fixture.source);
  assert.equal(inputs[0].program.role, 'served-classic-program');
  assert.equal(inputs[1].code, 'var ordinary = true;\n');
  assert.equal(inputs[2].code, 'unclaimedGlobal();\n', 'unclaimed physical source receives no family exemption');
  assert.deepEqual(classicPhysicalLocation(inputs[0].program, inputs[0].file, 2), {
    file: path.join(fixture.root, fixture.manifest.sourceMembers[1]), line: 3,
  });
  assert.deepEqual(classicPhysicalLocation(undefined, inputs[1].file, 1), { file: inputs[1].file, line: 1 });
  const member = fixture.manifest.sourceMembers[0];
  writeClassicFixtureFile(fixture, member, fixture.current.get(member).replace('first = 1', 'first = 2'));
  assert.throws(() => clientAnalysisSources(options), /BC-/, 'changed backing bytes cannot be hidden from the lint');
});

test('classic v3 physical origins count every ECMAScript line terminator and CRLF once', t => {
  const { clientAnalysisSources, classicPhysicalLocation } = require('../tools/split-file/browser-consumer-roles');
  for (const terminator of ['\r', '\r\n', '\u2028', '\u2029']) {
    const fixture = classicDiskFixture(t, `var a = 0;${terminator}var b = 0;\nmissing();\n`, { target: 3 });
    const file = path.join(fixture.root, fixture.entry);
    const rows = clientAnalysisSources({ projectRoot: fixture.root,
      scriptOrder: [{ src: 'js/classic.js', index: 0 }], files: [file] });
    const owner = fixture.manifest.sourceMembers.find(member => fixture.current.get(member).includes('missing();'));
    assert.ok(owner, 'the unresolved call has one actual physical member');
    assert.deepEqual(classicPhysicalLocation(rows[0].program, file, 3), {
      file: path.join(fixture.root, owner), line: 3,
    }, JSON.stringify(terminator));
  }
});

test('classic v3 inheritance binds one entire real parent tuple and never stitches parents', () => {
  const { checkIsolatedCommit } = require('../tools/check-isolated-commit');
  const { classicManifestPath, classicPlanPath } = require('../tools/logical-classic-source');
  const crypto = require('node:crypto');
  const fixture = classicFixture('var first = 1;\nfunction second() { return first; }\n', { target: 3 });
  const manifest = classicManifestPath(fixture.entry), plan = classicPlanPath(fixture.entry);
  const files = [...fixture.current.keys()];
  function run({ merge = true, alter = () => {}, proofStatus = 1 } = {}) {
    const staged = new Map(fixture.current);
    const head = new Map([[fixture.entry, fixture.source]]);
    const other = new Map(fixture.current);
    const modes = new Map();
    const parents = new Map([[':', staged], ['HEAD', head], ['MERGE_HEAD', other]]);
    alter({ staged, head, other, modes });
    const calls = [];
    const result = checkIsolatedCommit(files, {
      mergeCommit: merge,
      readStaged: file => staged.get(file) ?? null,
      readParent: (ref, file) => parents.get(ref)?.get(file) ?? null,
      listManifests: ref => [...(parents.get(ref)?.keys() || [])].filter(file => file.startsWith('lint/split-manifests/')),
      readTuple: (ref, file) => {
        const value = parents.get(ref)?.get(file);
        if (value === undefined) return null;
        const bytes = Buffer.from(value);
        const oid = crypto.createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
        return { bytes, oid, mode: modes.get(`${ref}:${file}`) || '100644' };
      },
      runVerify: args => { calls.push(args); return { status: proofStatus, stdout: 'controlled proof result' }; },
    });
    return { result, calls };
  }
  const inherited = run();
  assert.equal(inherited.result.ok, true, inherited.result.reason);
  assert.deepEqual(inherited.calls, [], 'the complete second parent is valid inheritance even when HEAD is unsplit');
  for (const missing of [manifest, plan, fixture.entry, fixture.manifest.sourceMembers[0]]) {
    const outcome = run({ alter: ({ head, other }) => {
      head.set(missing, other.get(missing));
      other.delete(missing);
    } });
    assert.equal(outcome.result.ok, false, `cross-parent ${missing} cannot replace one whole family`);
  }
  for (const alter of [
    ({ modes }) => modes.set(`MERGE_HEAD:${fixture.manifest.sourceMembers[0]}`, '100755'),
    ({ other }) => other.set(fixture.manifest.sourceMembers[0], other.get(fixture.manifest.sourceMembers[0]) + '// changed\n'),
  ]) assert.equal(run({ alter }).result.ok, false, 'different mode or raw body must require a fresh proof');
  const fresh = run({ merge: false });
  assert.equal(fresh.result.ok, false);
  assert.equal(fresh.calls.length, 1);
  assert.deepEqual(fresh.calls[0], ['verify', '--staged', '--plan', plan]);
});


function browserOwnershipFixture(t) {
  const { sha256 } = require('../tools/split-file/browser-common');
  const { bindPlanCompanions, emitBrowserBatch } = require('../tools/split-file/browser-delivery');
  const scanner = require('../tools/stabilization-lint');
  const entry = 'public/js/timers.js';
  const source = '(function () {\nfunction first() {\n  setTimeout(function one() {}, 1000);\n}\n'
    + 'function second() {\n  setTimeout(function two() {}, 2000);\n}\nwindow.Timers = { first, second };\n})();\n';
  const model = analyze(source, { kind: 'browser-iife', entry });
  const planned = plan(model, { entry, sourceSha256: sha256(source), target: 1000 });
  const companions = new Map([['public/index.html', { text: '<script src="js/timers.js"></script>\n', mode: 0o644 }]]);
  companions.get('public/index.html').sha256 = sha256(companions.get('public/index.html').text);
  bindPlanCompanions(planned, companions);
  const planPath = 'lint/split-plans/public-js-timers.json';
  const rawPlan = JSON.stringify(sortValue(planned), null, 2) + '\n';
  const family = { source, model, plan: JSON.parse(rawPlan), planPath, planSha256: sha256(rawPlan) };
  const batch = emitBrowserBatch({ families: [family], companions });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-policy-origin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text); };
  for (const [file, text] of batch.files) write(file, text);
  write(planPath, rawPlan);
  const manifest = batch.manifests.get(entry);
  const context = { root, writeRoot: root, entry, originalSource: source, plan: family.plan, manifest,
    files: manifest.files, layoutDir: family.plan.layout.dir, emitted: file => fs.readFileSync(path.join(root, file), 'utf8') };
  const originals = scanner.scanSourceFile(source, entry, { repoRoot: root });
  const discovered = manifest.files.flatMap(file => scanner.scanSourceFile(context.emitted(file), file, { repoRoot: root }));
  const run = (overrides = {}, raw = originals, actual = discovered) =>
    require('../tools/split-file/ownership-relocation').ownershipRelocation({ ...context, ...overrides }, scanner, raw, actual);
  return { root, entry, source, manifest, context, originals, discovered, run, write };
}

test('browser v2 ownership authenticates whole modules and preserves each original site policy', t => {
  const f = browserOwnershipFixture(t);
  const unrelated = require('../tools/stabilization-lint').scanSourceFile(
    'setTimeout(function ordinarySibling() {}, 1000);\n', `${f.context.layoutDir}/transport.js`, { repoRoot: f.root });
  const pairs = f.run({}, f.originals, [...f.discovered, ...unrelated]);
  assert.equal(f.originals.length, 2);
  assert.equal(pairs.size, 2);
  const { originalPolicy } = require('../tools/split-file/ownership-relocation');
  const document = { registrations: f.originals.map((row, index) => ({ ...row,
    capabilityId: `timer-${index}`, authority: `authority-${index}`, contractScenarios: [`scenario-${index}`],
    transition: { state: `state-${index}` } })) };
  const policies = f.discovered.map(row => originalPolicy(document, pairs.get(row.fingerprint)));
  assert.deepEqual(policies.map(row => row.capabilityId), ['timer-0', 'timer-1']);
  assert.deepEqual(policies.map(row => row.transition.state), ['state-0', 'state-1']);
  assert.notEqual(policies[0].fingerprint, policies[1].fingerprint);
});

test('browser v2 ownership rejects unbound source, metadata, physical paths and incomplete occurrence claims', t => {
  for (const label of ['source', 'originals', 'discovered', 'record range', 'member bytes', 'missing member',
    'duplicate member', 'extra member', 'symlink', 'executable', 'plan bytes']) {
    const f = browserOwnershipFixture(t), overrides = {};
    const member = f.manifest.browserFiles.find(file => f.context.emitted(file).includes('setTimeout'));
    if (label === 'source') overrides.originalSource = f.source + '\n';
    if (label === 'originals') { assert.throws(() => f.run({}, f.originals.slice(1)), /L-9/); continue; }
    if (label === 'discovered') { assert.throws(() => f.run({}, f.originals, f.discovered.slice(1)), /L-9/); continue; }
    if (label === 'record range') { const file = f.manifest.logical.recordPath;
      const record = JSON.parse(f.context.emitted(file)); record.statements[0].originalRange[0] += 1;
      f.write(file, JSON.stringify(record)); }
    if (label === 'member bytes') f.write(member, f.context.emitted(member).replace('1000', '9999'));
    if (label === 'missing member') fs.unlinkSync(path.join(f.root, member));
    if (label === 'duplicate member') overrides.files = [...f.manifest.files, member];
    if (label === 'extra member') f.write(`${f.context.layoutDir}/parts/unknown.js`, 'setTimeout(function extra() {}, 1);\n');
    if (label === 'symlink') { const target = path.join(f.root, member); fs.renameSync(target, target + '.saved');
      fs.symlinkSync(target + '.saved', target); }
    if (label === 'executable') fs.chmodSync(path.join(f.root, member), 0o755);
    if (label === 'plan bytes') f.write('lint/split-plans/public-js-timers.json', JSON.stringify(f.context.plan));
    assert.throws(() => f.run(overrides), /L-9/, label);
  }
});
