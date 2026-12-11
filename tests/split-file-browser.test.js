'use strict';

// The browser split kinds are proved the same way the cjs kind is: split a fixture, run the
// fixture BEFORE and AFTER in one shared `vm` global environment, and require the observable JSON to be
// identical -- then re-derive the whole tree with verifyTree and require every byte to match.
//
// An HTML page whose inline block is replaced, in place, by classic-script tags. Nothing is
// rewritten, so the only thing that can break is order: hoisting, top-level `let`/`class` scope and the
// tags' position in the document.
// An IIFE file (`window.X = (function () { … })()` and a `void (function () { … })()`): the
// namespace substitution must keep cross-part calls, the shared `S` state and the exported surface.
//
// Every case runs in a temp directory (never write inside the worktree).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const { analyze, largestInlineScript } = require('../tools/split-file/analyze.js');
const { verifyTree } = require('../tools/split-file/verify.js');
const { emitHtmlInline } = require('../tools/split-file/emit-html-inline.js');
const { countLines } = require('../tools/split-file/rewrite-ops.js');
const { readDashboardClientSource } = require('../packages/ctm/bin/dashboard-client-source.js');

const REPO = path.resolve(__dirname, '..');
const SPLIT = path.join(REPO, 'tools', 'split-file.js');
const FIXTURES = path.join(REPO, 'tests', 'fixtures', 'split-file', 'browser');
// The frozen v1 plan (browser-v1-plan.json) pins the sha256 of the tools-layout iife-assign.js bytes. A
// branded export rewrites that fixture's text but not the frozen digest, so the historical v1 cases that
// replay the frozen plan are skipped there with the reason instead of failing on source-sha-mismatch.
const FROZEN_V1_SKIP = (() => {
  const frozen = JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'fixtures', 'split-file', 'browser-v1-plan.json'), 'utf8'));
  const bytes = fs.readFileSync(path.join(FIXTURES, 'iife-assign.js'));
  return require('node:crypto').createHash('sha256').update(bytes).digest('hex') === frozen.sourceSha256
    ? false : 'the frozen v1 plan pins the unbranded iife-assign.js bytes; this tree carries a branded copy';
})();
const RUNNER = path.join(FIXTURES, 'run-browser-fixture.js');
const TARGET = '12';
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
const PROJECT_DIRS = projectDirs();

test('browser v2: batch emission exposes a pure complete-family API', () => {
  const emitter = require('../tools/split-file/emit-browser-iife.js');
  assert.equal(typeof emitter.emitBrowserBatch, 'function', 'the producer must expose authentic-base batch composition');
  const batch = emitter.emitBrowserBatch({ families: [], companions: new Map(), root: REPO });
  assert.ok(batch.files instanceof Map);
  assert.ok(batch.manifests instanceof Map);
  assert.ok(batch.provenance instanceof Map);
  assert.deepEqual(batch.refusals, []);
});

// Every caller registers `t.after(() => fs.rmSync(dir, { recursive: true, force: true }))`: the host
// TMPDIR has no sweep, so an unregistered dir is a permanent leftover under a plain `node --test`.
function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-browser-'));
}

function write(absolute, text) {
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text);
}

function read(absolute) {
  return fs.readFileSync(absolute, 'utf8');
}

function split(args, cwd) {
  return execFileSync(process.execPath, [SPLIT, ...args], { cwd, encoding: 'utf8' });
}

function observe(target) {
  return JSON.parse(execFileSync(process.execPath, [RUNNER, target], { encoding: 'utf8' }));
}

function reader(treeDir) {
  return (relPath) => {
    const absolute = path.join(treeDir, relPath);
    return fs.existsSync(absolute) ? read(absolute) : null;
  };
}

function planOf(dir) {
  return JSON.parse(read(path.join(dir, 'plan.json')));
}

// These historical cases intentionally exercise the original v1 contract. The fixture is the
// immutable baseline shape; its source digest is re-derived by the same canonical v1 planner
// from the actual fixture bytes, which may have undergone the supported export brand transform.
function legacyBrowserPlan(args, cwd) {
  const entry = args[1];
  const { plan } = require('../tools/split-file/plan.js');
  const { planForKind } = require('../tools/split-file.js');
  const { sha256 } = require('../tools/split-file/emit-cjs.js');
  const source = read(path.join(cwd, entry));
  const model = analyze(source, { kind: 'browser-iife', entry });
  const planned = planForKind(plan(model, { entry, target: Number(TARGET), cap: 1500,
    layoutDir: entry.replace(/\.js$/, ''), sourceSha256: sha256(source), version: 1 }),
  { kind: 'browser-iife', entry, name: args.includes('--name') ? args[args.indexOf('--name') + 1] : undefined });
  planned.container = { file: 'public/index.html', src: path.posix.basename(entry) };
  if (entry === 'public/js/iife-assign.js') {
    const historical = JSON.parse(read(path.join(REPO, 'tests/fixtures/split-file/browser-v1-plan.json')));
    const { sourceSha256: historicalDigest, ...expectedShape } = historical;
    const { sourceSha256: actualDigest, ...actualShape } = planned;
    assert.match(historicalDigest, /^[a-f0-9]{64}$/);
    assert.equal(actualDigest, sha256(source), 'canonical v1 plan binds the actual exported fixture bytes');
    assert.deepEqual(actualShape, expectedShape, 'every immutable v1 baseline field other than the source digest remains exact');
  }
  write(path.join(cwd, 'plan.json'), JSON.stringify(planned));
}

// The support scripts a page loads with `<script src>` around its inline block: they must keep loading.
function writeSupportScripts(dir, inTree) {
  for (const name of ['a', 'b', 'c', 'tail']) {
    const relative = `support-${name}.js`;
    const body = `window.SUPPORT_${name.toUpperCase()} = '${name}';\n`;
    write(path.join(dir, relative), body);
    if (inTree) write(path.join(dir, 'tree', relative), body);
  }
}

test('an inline block splits into fn/init files whose vm behaviour and document bytes are unchanged', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(path.join(dir, 'page.html'), read(path.join(FIXTURES, 'inline.html')));
  const pagePath = path.join(dir, 'page.html');
  const original = read(pagePath);
  writeSupportScripts(dir, false);
  const before = observe(pagePath);

  split(['plan', 'page.html', '--out', 'plan.json', '--target', TARGET], dir);
  const applied = split(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir);
  writeSupportScripts(dir, true);

  const plan = planOf(dir);
  assert.equal(plan.kind, 'html-inline');
  assert.equal(plan.layout.state, null);

 // The parts are `fn-NN-<slug>.js`, the init files `init-NN.js`, in plan order, and each tag carries the
 // asset-epoch placeholder the surrounding tags use.
  const emitted = fs.readdirSync(path.join(dir, 'tree', 'js', 'index')).sort();
  assert.deepEqual(emitted.filter((name) => name.startsWith('fn-')), plan.parts.map((part) => `fn-${part.id}.js`));
  assert.deepEqual(emitted.filter((name) => name.startsWith('init-')), plan.init.map((file) => `init-${file.id}.js`));
  const rewrittenPage = read(path.join(dir, 'tree', 'page.html'));
  for (const name of emitted) {
    assert.match(rewrittenPage, new RegExp(`<script src="js/index/${name.replace(/\./g, '\\.')}\\?v=__CTM_ASSET_EPOCH__"></script>`));
  }
  assert.ok(applied.includes(`apply: page.html -> ${emitted.length + 1} file(s)`), applied);

 // The manifest carries the oversize list -- empty here, because a fixture this small has no
 // part the plan could not cut. The index.html case records its frozen `createTerminal` part there.
  const manifest = JSON.parse(read(path.join(dir, 'tree', 'lint', 'split-manifests', 'page.html.json')));
  assert.equal(manifest.kind, 'html-inline');
  assert.equal(manifest.state, null);
  assert.deepEqual(manifest.oversize, []);

 // A function part holds ONLY function declarations: no evaluated statement may run before the inits.
  const acorn = require('../node_modules/acorn');
  for (const part of plan.parts) {
    const text = read(path.join(dir, 'tree', 'js', 'index', `fn-${part.id}.js`));
    const program = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
    for (const statement of program.body) assert.equal(statement.type, 'FunctionDeclaration', `${part.id} holds ${statement.type}`);
    for (const name of part.names) assert.match(text, new RegExp(`function ${name}\\(`));
 // Isolation: a generated header cites the rule by name and its public contributor page, never by a
 // private design path or internal section numbers.
    assert.ok(text.includes('// Design: file-size cap (docs/contributing/split-files.md).\n'), text.slice(0, 300));
    assert.doesNotMatch(text, /^\/\/ Design: .*(?:§|\b[A-Z]{1,2}-\d)/m);
  }

 // The observable behaviour, the globals and the load order are unchanged.
  const splitPage = path.join(dir, 'tree', 'page.html');
  assert.deepEqual(observe(splitPage), before);
  assert.ok(before.globals.includes('SUPPORT_TAIL'));

 // Byte identity outside the block: the replacement is one splice over the original document.
  const block = largestInlineScript(original);
  const rewritten = read(splitPage);
  assert.equal(rewritten.slice(0, block.tagStart), original.slice(0, block.tagStart));
  assert.ok(rewritten.endsWith(original.slice(block.tagEnd)));
  assert.ok(!rewritten.includes('function greet(')); // the code really moved

 // verify re-derives every emitted file from the plan and the original bytes.
  const model = analyze(original, { kind: 'html-inline', entry: 'page.html' });
  const result = verifyTree({ plan, originalSource: original, model, planPath: 'plan.json', tree: reader(path.join(dir, 'tree')) });
  assert.equal(result.ok, true, result.lines.join('\n'));
  assert.ok(result.lines.some((line) => line.startsWith('move-only: greet OK')));
  assert.ok(result.lines.every((line) => !line.includes('DIFF')));

 // One flipped byte in an emitted file is a DIFF, not a pass.
  const first = `js/index/fn-${plan.parts[0].id}.js`;
  const flipped = verifyTree({
    plan,
    originalSource: original,
    model,
    planPath: 'plan.json',
    tree: (relPath) => (relPath === first
      ? reader(path.join(dir, 'tree'))(relPath).replace('hi ', 'ho ')
      : reader(path.join(dir, 'tree'))(relPath)),
  });
  assert.equal(flipped.ok, false);
  assert.ok(flipped.lines.some((line) => line.startsWith(`verify: ${first} DIFF`)), flipped.lines.join('\n'));
});

// `plan --block` picks WHICH inline <script> the html-inline kind splits. The selector is
// recorded in the plan (plan.block) and read back by apply and by verify's model rebuild, so a plan whose
// block field is tampered proves a different region and FAILS instead of silently re-deriving the old one.
//
// A page with two inline blocks -- the LARGER one first (so `largest` is not `last`) -- and a
// `<script src>` between them (so the loaded-file refusal is reachable).
const BLOCK_PAGE = [
  '<html><body>',
  '<script>',
  'function firstBlock() { return 1; }',
  'function secondBlock() { return firstBlock() + 1; }',
  'window.main = secondBlock();',
  '</script>',
  '<script src="support.js"></script>',
  '<script>',
  'window.tail = (function () { return 42; })();',
  '</script>',
  '</body></html>',
  '',
].join('\n');

test('a two-block page splits its LAST block and verify re-derives it from plan.block', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(path.join(dir, 'page.html'), BLOCK_PAGE);
  write(path.join(dir, 'support.js'), "window.SUPPORT='x';\n");
  const original = read(path.join(dir, 'page.html'));

  split(['plan', 'page.html', '--block', 'last', '--out', 'plan.json', '--target', TARGET], dir);
  split(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir);
  const plan = planOf(dir);

 // The plan records the selector so every later consumer re-derives the SAME block.
  assert.equal(plan.kind, 'html-inline');
  assert.equal(plan.block, 'last');
  assert.equal(plan.parts.length, 0); // the tail block declares no top-level function
  assert.equal(plan.init.length, 1);

  const treeDir = path.join(dir, 'tree');
  const rewritten = read(path.join(treeDir, 'page.html'));
 // The FIRST (larger) block stays inline; the tail block is replaced in place by the emitted tag.
  assert.ok(rewritten.includes('function secondBlock()'), 'the largest block must stay inline');
  assert.ok(!rewritten.includes('window.tail ='), 'the tail block must have moved out');
  assert.match(rewritten, /<script src="js\/index\/init-01\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
  assert.ok(fs.existsSync(path.join(treeDir, 'js', 'index', 'init-01.js')));

 // verify rebuilds the model the way runVerify does: from the plan's own block field.
  const { buildModelForKind } = require('../tools/split-file/emit-cjs.js');
  const modelFor = (planned) => buildModelForKind(original, planned.entry, planned.kind, { block: planned.block });
  const result = verifyTree({ plan, originalSource: original, model: modelFor(plan), planPath: 'plan.json',
    tree: reader(treeDir) });
  assert.equal(result.ok, true, result.lines.join('\n'));

 // TAMPER: flip the plan's block field to the other selector. verify's model rebuild (modelFor -- the same
 // derivation runVerify performs) then targets the WRONG region, so the proof fails: either the emitted
 // bytes differ from the committed tree, or the tampered plan's ranges cannot cover the other block and the
 // derivation refuses. It may never pass.
  const tampered = { ...plan, block: 'largest' };
  let tamperedVerdict = null;
  try {
    tamperedVerdict = verifyTree({ plan: tampered, originalSource: original, model: modelFor(tampered),
      planPath: 'plan.json', tree: reader(treeDir) });
  } catch (error) {
    assert.equal(error.code, 'statement-not-in-plan', `unexpected tamper failure: ${error.message}`);
  }
  assert.notEqual(tamperedVerdict === null ? false : tamperedVerdict.ok, true,
    (tamperedVerdict?.lines || []).join('\n'));
});

test('a plan made without --block is unchanged (no block field) and still splits the largest block', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(path.join(dir, 'page.html'), BLOCK_PAGE);
  split(['plan', 'page.html', '--out', 'default.json', '--target', TARGET], dir);
  split(['plan', 'page.html', '--block', 'largest', '--out', 'explicit.json', '--target', TARGET], dir);

  const fallback = JSON.parse(read(path.join(dir, 'default.json')));
  const explicit = JSON.parse(read(path.join(dir, 'explicit.json')));
 // The default plan carries NO new key: that absence is what makes it byte-identical to the pre-selector
 // tool's output (the only thing this change could have added).
  assert.equal('block' in fallback, false);
  assert.equal(explicit.block, 'largest');
  const explicitWithoutBlock = { ...explicit };
  delete explicitWithoutBlock.block;
  assert.deepEqual(fallback, explicitWithoutBlock);

 // ... and it still selects the LARGEST block (the first one), not the tail.
  split(['apply', '--plan', 'default.json', '--dry-run', 'tree'], dir);
  const rewritten = read(path.join(dir, 'tree', 'page.html'));
  assert.ok(rewritten.includes('window.tail ='), 'the tail block must stay inline under the default');
  assert.ok(!rewritten.includes('function secondBlock()'), 'the largest block must have moved out');
});

// The count-baseline relocation cohort an html-inline split implies. Its files are
// emitted FLAT into the layout directory itself (`<dir>/fn-NN.js`, `<dir>/init-NN.js`) and the page is
// rewritten in place, so the cohort is that one directory -- unlike the cjs/browser kinds, whose files land
// in `<dir>/parts` + `<dir>/init`. A destination is matched by prefix, so the single directory name covers
// every flat file the split emitted. The entry's extension is the only signal the spelling needs, so every
// existing .js cohort stays byte-identical (the batch path and tools/split-file/ledger-source-view.js both
// hand relocationSpecFor a plain { entry, layoutDir }).
test('relocationSpecFor names the flat layout directory for an .html entry and keeps .js cohorts byte-identical', () => {
  const { relocationSpecFor } = require('../tools/split-file/ledgers-count.js');
  const ctx = (entry, layoutDir) => ({ entry, layoutDir, files: [], writeRoot: '', root: '' });
  const html = `${PROJECT_DIRS.ctm}/public/index.html`, htmlLayout = `${PROJECT_DIRS.ctm}/public/js/index`;
  const js = `${PROJECT_DIRS.ctm}/public/js/app.js`, jsLayout = `${PROJECT_DIRS.ctm}/public/js/app`;
 // html-inline: the cohort is the layout directory, both relative to CTM (the default project) ...
  assert.equal(relocationSpecFor(ctx(html, htmlLayout)), 'public/index.html=public/js/index');
 // ... and to the repository root (the layout-literal-lint project is the root itself).
  assert.equal(relocationSpecFor(ctx(html, htmlLayout), ''), `${html}=${htmlLayout}`);
 // cjs/browser are unchanged: the historical parts/init spelling, CTM default and root project alike.
  assert.equal(relocationSpecFor(ctx(js, jsLayout)), 'public/js/app.js=public/js/app/parts,public/js/app/init');
  assert.equal(relocationSpecFor(ctx(js, jsLayout), ''), `${js}=${jsLayout}/parts,${jsLayout}/init`);
});

// The html-inline ownership branch re-derives the page's block from the plan (so a
// tampered plan.block proves a different region) and pairs every moved file-and-ordinal surface with the
// flat file that now holds it -- here the page's own `setTimeout`. Proved end to end through the real
// plan/apply CLI over a temp tree, exactly as the ledger pass invokes it.
test('the html-inline ownership branch pairs the page\'s moved timer with its flat emitted file', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = `${PROJECT_DIRS.ctm}/public/index.html`;
  const emittedRel = `${PROJECT_DIRS.ctm}/public/js/index/init-01.js`;
 // The plan path the tool derives from the entry (`lint/split-plans/<slug>.json`), spelled the same way.
  const planRel = `lint/split-plans/${entry.replace(/\//g, '-').replace(/\.[^.]*$/, '')}.json`;
  const manifestRel = `lint/split-manifests/${entry.replace(/\//g, '-')}.json`;
  const page = [
    '<!doctype html>', '<html><body>', '<div id="app"></div>', '<script>', "'use strict';",
    'window.boot = function () { return 1; };',
    'setTimeout(function () { window.tick = 1; }, 30000);',
    '</script>', '</body></html>', '',
  ].join('\n');
  write(path.join(dir, entry), page);
  split(['plan', entry, '--block', 'last', '--target', TARGET], dir);
  split(['apply', '--plan', planRel], dir);
  const plan = JSON.parse(read(path.join(dir, planRel)));
  const manifest = JSON.parse(read(path.join(dir, manifestRel)));
  assert.equal(plan.kind, 'html-inline');
  assert.equal(plan.block, 'last');
  assert.deepEqual([...manifest.files].sort(), [emittedRel, entry].sort());

  const stabilization = require('../tools/stabilization-lint.js');
  const { htmlInlineOwnershipOrigins } = require('../tools/split-file/ownership-relocation.js');
 // The page keeps every surface the split never touched; only the file-and-ordinal kinds are re-keyed.
  const originals = stabilization.scanSourceFile(page, entry, { repoRoot: dir });
  assert.deepEqual(originals.map((row) => `${row.kind}:${row.locator}`), [`recovery-timer:${entry}:setTimeout#1`]);

  const context = () => ({ root: dir, writeRoot: dir, entry, layoutDir: plan.layout.dir, plan, manifest,
    files: manifest.files, originalSource: page });
  const pairs = htmlInlineOwnershipOrigins(context(), stabilization, originals, []);
 // One pair, keyed by the EMITTED file's fingerprint, valued by the page's original surface.
  assert.equal(pairs.size, 1);
  const emittedSurfaces = stabilization.scanSourceFile(read(path.join(dir, emittedRel)), emittedRel, { repoRoot: dir });
  assert.deepEqual(emittedSurfaces.map((row) => `${row.kind}:${row.locator}`), [`recovery-timer:${emittedRel}:setTimeout#1`]);
  assert.equal(pairs.get(emittedSurfaces[0].fingerprint).locator, `${entry}:setTimeout#1`);

 // A tampered emitted byte is refused, never silently accepted as proof.
  write(path.join(dir, emittedRel), `${read(path.join(dir, emittedRel))}\n`);
  assert.throws(() => htmlInlineOwnershipOrigins(context(), stabilization, originals, []),
    /tampered or stale emitted bytes/);
});

// The browser-iife fixture pair: `window.X = (function () { … })()` (memda-session.js) and a file-level
// `'use strict'` + `void (function () { … })()` (m/app.js). Both are reached through auto-detection
// (`public/**` + an IIFE shape), so no --kind flag is passed.
const IIFE_CASES = [
  {
    fixture: 'iife-assign.js',
    name: 'MemdaSession',
    strictInParts: true,
    flag: [],
 // `var WRAPPED =\n 1 +\n 2;` is a bound declaration, so its head alone is spliced to `S.WRAPPED`
 // and the initializer's own bytes -- the line break and the two-space indent -- stay in the emitted file.
    wrapped: 'S.WRAPPED =\n    1 +\n    2;',
  },
 // m/app.js is a void IIFE with no assignment target, so its core name is stated, not derived.
  { fixture: 'iife-void.js', name: 'CtmMobile', strictInParts: true, flag: ['--name', 'CtmMobile'] },
];

for (const scenario of IIFE_CASES) {
  test(`${scenario.fixture} keeps its surface and its cross-part state`, { skip: scenario.fixture === 'iife-assign.js' ? FROZEN_V1_SKIP : false }, (t) => {
    const dir = tmpdir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const entry = `public/js/${scenario.fixture}`;
    const base = scenario.fixture.replace(/\.js$/, '');
    write(path.join(dir, entry), read(path.join(FIXTURES, scenario.fixture)));
    write(path.join(dir, 'public', 'index.html'),
      `<!doctype html>\n<html><body>\n<script src="js/${scenario.fixture}?v=__CTM_ASSET_EPOCH__"></script>\n</body></html>\n`);
    const original = read(path.join(dir, entry));
    const before = observe(path.join(dir, 'public', 'index.html'));
    assert.ok(before.observations.length >= 2, 'the fixture must run its cross-part calls at load');

    legacyBrowserPlan(['plan', entry, '--out', 'plan.json', '--target', TARGET, ...scenario.flag], dir);
    const plan = planOf(dir);
    assert.equal(plan.kind, 'browser-iife');
    assert.equal(plan.container.file, 'public/index.html');
    split(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir);

 // The single tag is replaced in place, in plan order, reusing the original ?v= token.
    const page = read(path.join(dir, 'tree', 'public', 'index.html'));
    assert.ok(!page.includes(`src="js/${scenario.fixture}`), page);
    assert.ok(page.includes(`src="js/${base}/core.js?v=__CTM_ASSET_EPOCH__"`), page);
    for (const part of plan.parts) assert.ok(page.includes(`src="js/${base}/parts/${part.id}.js?v=__CTM_ASSET_EPOCH__"`), part.id);
    for (const init of plan.init) assert.ok(page.includes(`src="js/${base}/init/${init.id}.js?v=__CTM_ASSET_EPOCH__"`), init.id);

 // core.js creates the namespace the parts resolve through.
    const core = read(path.join(dir, 'tree', `public/js/${base}/core.js`));
    assert.ok(core.includes(`window.__${scenario.name}Core = { S: Object.create(null), parts: Object.create(null) };`));

 // Every part is the browser-iife wrapper, keeps the directive, and shares the one core object.
    for (const part of plan.parts) {
      const text = read(path.join(dir, 'tree', `public/js/${base}/parts/${part.id}.js`));
      assert.ok(text.startsWith('(function (C) {\n'), part.id);
      assert.ok(text.includes('const S = C.S, P = C.parts;'), part.id);
      assert.ok(text.trimEnd().endsWith(`})(window.__${scenario.name}Core);`), part.id);
      if (scenario.strictInParts) assert.ok(text.includes("'use strict';"), part.id);
      assert.ok(text.includes(`C.parts.${part.alias} = {`), part.id);
      assert.ok(!text.includes('require('), part.id);
    }

 // Cross-part calls are resolved at call time through the part namespace, never destructured at load.
    const runPart = plan.parts.find((part) => part.names.includes('run'));
    const runText = read(path.join(dir, 'tree', `public/js/${base}/parts/${runPart.id}.js`));
    assert.match(runText, /P\.[A-Za-z_$][\w$]*\./);

 // A bound declaration is spliced at its head, never reprinted, so a wrapped
 // initializer keeps its newline and indentation in the emitted file.
    if (scenario.wrapped) {
      const inits = plan.init
        .map((init) => read(path.join(dir, 'tree', `public/js/${base}/init/${init.id}.js`)))
        .join('\n');
      assert.ok(inits.includes(scenario.wrapped), `the wrapped initializer was reprinted:\n${inits}`);
    }

 // The observable behaviour is identical: the exported surface, the shared mutable state through S,
 // and the call results across parts.
    const after = observe(path.join(dir, 'tree', 'public', 'index.html'));
    assert.deepEqual(after, before);
    assert.deepEqual(after.surface, before.surface);
    assert.deepEqual(after.globals, before.globals);

    const model = analyze(original, { kind: 'browser-iife', entry });
    const result = verifyTree({
      plan, originalSource: original, model, planPath: 'plan.json',
      cwd: dir,
      containerSource: read(path.join(dir, 'public', 'index.html')),
      tree: reader(path.join(dir, 'tree')),
    });
    assert.equal(result.ok, true, result.lines.join('\n'));
 // The tag replacement is byte-compared too, so a wrong src or a lost tag is a verify failure.
    assert.ok(result.lines.includes('verify: public/index.html OK'), result.lines.join('\n'));
  });
}

// The dual-mode fixture: the shape of public/js/state-sync-client.js -- one
// top-level IIFE whose body reaches the CommonJS globals ONLY behind `typeof` guards, so the same file is
// a browser classic script and a Node `require` target. `analyze` marks this `dualMode`, and the split
// must then keep BOTH loads working: the code moves to `globalThis.__<Name>Core` for the browser, and the
// entry keeps its path as the Node loader that binds the CommonJS seam.
//
// The fixture is written into the temp dir rather than checked in as a fixture file: the test-file-count
// ceiling is at its limit, so this file's cases must not add a new one under tests/fixtures/.
const DUAL_ENTRY = 'public/js/dual-fixture.js';
const DUAL_DEP = 'public/js/dual-dep.js';
const DUAL_NAME = 'DualFixture';
const DUAL_DEP_SOURCE = [
  "'use strict';",
  'let bumps = 0;',
  'module.exports = {',
  '  bump: function () {',
  '    bumps += 1;',
  '    return bumps * 10;',
  '  },',
  '};',
  '',
].join('\n');
const DUAL_SOURCE = [
  '(function () {',
  "  'use strict';",
  '  // The dual signal: both CommonJS reads sit behind a `typeof` guard, so a browser load never throws.',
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
  '  function surfaceKeys() {',
  '    return Object.keys(api).sort().join(',');',
  '  }',
  '',
  '  const api = { label: label, run: run, surfaceKeys: surfaceKeys };',
  "  if (typeof window !== 'undefined') window.DualFixture = api;",
  "  if (typeof module !== 'undefined' && module.exports) module.exports = api;",
  '})();',
  '',
].join('\n');

function dualPage() {
  return `<!doctype html>\n<html><body>\n<script src="js/dual-fixture.js?v=__CTM_ASSET_EPOCH__"></script>\n</body></html>\n`;
}

// The Node side loads the split entry in a CHILD process. `require()` here would be a computed
// specifier (the temp path only exists at runtime), which is exactly what tools/dynamic-require-lint.js
// ratchets down to zero and what its baseline (tests/dynamic-requires.json) must not be widened for.
const API_PROBE = [
  'const api = require(process.env.SPLIT_PROBE_ENTRY);',
  "process.stdout.write(JSON.stringify({ keys: Object.keys(api).sort(), label: api.label(), run: api.run(), surfaceKeys: api.surfaceKeys() }));",
].join('\n');

function probeApi(absolute) {
  const stdout = execFileSync(process.execPath, ['-e', API_PROBE], {
    encoding: 'utf8',
    env: { ...process.env, SPLIT_PROBE_ENTRY: absolute },
  });
  return JSON.parse(stdout);
}

// Case (a): `require(<entry>)` in Node returns the same own keys, with working functions, as
// `require(<original>)`.
// Case (c): a relative `require` inside the MOVED code still resolves from the ENTRY's directory -- the
// specifier is never rebased, so `S.__require` is the entry's own `require`.
test('a dual-mode IIFE loads from Node require and from a browser vm with one surface', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(path.join(dir, DUAL_ENTRY), DUAL_SOURCE);
  write(path.join(dir, DUAL_DEP), DUAL_DEP_SOURCE);
  write(path.join(dir, 'public', 'index.html'), dualPage());

 // The pre-split file as Node sees it: the reference surface the split has to reproduce.
  const originalApi = probeApi(path.join(dir, DUAL_ENTRY));
  assert.deepEqual(originalApi.keys, ['label', 'run', 'surfaceKeys']);
  assert.equal(originalApi.label, 'node-dep');
  const reference = originalApi.run; // `node-dep:10` -- dep.bump() counts inside the fixture's own dep
  assert.equal(reference, 'node-dep:10');

  legacyBrowserPlan(['plan', DUAL_ENTRY, '--out', 'plan.json', '--target', TARGET, '--name', DUAL_NAME], dir);
  const plan = planOf(dir);
  assert.equal(plan.kind, 'browser-iife');
  split(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir);

  const treeDir = path.join(dir, 'tree');
  const manifest = JSON.parse(read(path.join(treeDir, 'lint', 'split-manifests', 'public-js-dual-fixture.js.json')));
  assert.equal(manifest.dualMode, true, 'analyze must report the typeof-guarded CommonJS reads');
  assert.equal(manifest.state, 'public/js/dual-fixture/core.js');

 // manifest.files IS the entry's logical content in load order: core + every part + every init. The
 // container page and the entry loader are edits, not the entry's code, so neither is listed.
  const order = manifest.files;
  assert.equal(order[0], manifest.state);
  assert.deepEqual(order, [manifest.state]
    .concat(plan.parts.map((part) => `public/js/dual-fixture/parts/${part.id}.js`))
    .concat(plan.init.map((init) => `public/js/dual-fixture/init/${init.id}.js`)));
  assert.ok(!order.includes(DUAL_ENTRY), 'the entry loader is not part of the entry\'s logical content');
  assert.ok(!order.includes('public/index.html'), 'the container page is not the entry\'s code');

 // The browser keeps loading the same files in the same order, and never the entry.
  const page = read(path.join(treeDir, 'public', 'index.html'));
  assert.ok(!page.includes('src="js/dual-fixture.js'), page);
  assert.ok(page.includes('src="js/dual-fixture/core.js?v=__CTM_ASSET_EPOCH__"'), page);
  for (const rel of order) {
    assert.ok(page.includes(`src="${rel.replace('public/js/', 'js/')}?v=__CTM_ASSET_EPOCH__"`), rel);
  }

 // The core object is on `globalThis` (the one spelling `window` and Node both give) and re-exports
 // itself, so the browser load is unchanged and the Node loader has something to require.
  const core = read(path.join(treeDir, manifest.state));
  assert.ok(core.includes(`globalThis.__${DUAL_NAME}Core = { S: Object.create(null), parts: Object.create(null) };`), core);
  assert.ok(core.includes('if (typeof module !== \'undefined\' && module.exports) module.exports = globalThis.__'), core);
  assert.ok(!core.includes('window.__'), 'the namespace must not be spelled `window.` in dual mode');

 // Isolation: core.js and the dual entry loader cite the rule by name and its public contributor page.
  assert.ok(core.includes('// Design: file-size cap (docs/contributing/split-files.md).\n'), core.slice(0, 300));
  const dualLoader = read(path.join(treeDir, DUAL_ENTRY));
  assert.ok(dualLoader.includes('// Design: file-size cap (docs/contributing/split-files.md).\n'), dualLoader.slice(0, 800));
  assert.doesNotMatch(core, /^\/\/ Design: .*(?:§|\b[A-Z]{1,2}-\d)/m);
  assert.doesNotMatch(dualLoader, /^\/\/ Design: .*(?:§|\b[A-Z]{1,2}-\d)/m);

 // (c) The dep is written ONLY beside the entry. A rebased specifier would look for it under the part
 // directory and fail, so this write is the proof that the literal was left exactly as it was.
  write(path.join(treeDir, DUAL_DEP), DUAL_DEP_SOURCE);
  const moved = order.slice(1).map((rel) => read(path.join(treeDir, rel))).join('\n');
  assert.ok(moved.includes("S.__require('./dual-dep')"), moved.slice(0, 600));
  assert.ok(!moved.includes("'../dual-dep'"), 'the specifier must not be rebased');
  assert.ok(!moved.includes('dual-fixture/dual-dep'), 'the specifier must not be rebased');

 // Every moved file reaches the CommonJS globals ONLY through the core object's seam -- no bare
 // `require(` / `module` is left for the browser classic-script load to trip over.
  for (const rel of order.slice(1)) {
    const text = read(path.join(treeDir, rel));
    assert.ok(!/(^|[^.\w])require\s*\(/.test(text), `${rel} keeps a bare require()`);
    assert.ok(!/(^|[^.\w])module\b/.test(text), `${rel} keeps a bare module`);
    assert.ok(text.includes('const S = C.S, P = C.parts;'), rel);
  }

 // The entry keeps its path and is rewritten to the Node loader, which binds the seam on
 // the core object's STATE object -- that is the `S` every wrapper calls.
  const loader = read(path.join(treeDir, DUAL_ENTRY));
  assert.ok(loader.includes("const C = require('./dual-fixture/core');"), loader);
  assert.ok(loader.includes('const S = C.S;'), loader);
  assert.ok(loader.includes('S.__module = module; S.__require = require;'), loader);
  for (const id of plan.parts.map((part) => part.id)) {
    assert.ok(loader.includes(`require('./dual-fixture/parts/${id}')`), id);
  }
  for (const id of plan.init.map((init) => init.id)) {
    assert.ok(loader.includes(`require('./dual-fixture/init/${id}')`), id);
  }

 // (a) The Node load: same own keys, same function results, same surface as the original.
  const splitApi = probeApi(path.join(treeDir, DUAL_ENTRY));
  assert.deepEqual(splitApi.keys, originalApi.keys);
  assert.equal(splitApi.label, 'node-dep');
  assert.equal(splitApi.run, reference); // the split tree's own dep, same result from the same code
  assert.equal(splitApi.surfaceKeys, originalApi.surfaceKeys);

 // (b) The browser load: core + every part + every init in plan order, in a vm where `window` IS the
 // global object and neither `module` nor `require` exists. The same API keys must appear on
 // `window.<Global>`.
  const vm = require('node:vm');
  const sandbox = { console };
  vm.createContext(sandbox);
  sandbox.window = sandbox;
  assert.equal(typeof sandbox.module, 'undefined');
  assert.equal(typeof sandbox.require, 'undefined');
  for (const rel of order) vm.runInContext(read(path.join(treeDir, rel)), sandbox, { filename: rel });

  assert.ok(sandbox.window[DUAL_NAME], `window.${DUAL_NAME} was not assigned`);
  assert.deepEqual(Object.keys(sandbox.window[DUAL_NAME]).sort(), originalApi.keys);
  assert.equal(sandbox.window[DUAL_NAME].label(), 'browser');
  assert.equal(sandbox.window[DUAL_NAME].run(), 'browser:-1');
  assert.equal(typeof sandbox.module, 'undefined', 'the split must not define a browser `module`');
  assert.equal(typeof sandbox.require, 'undefined', 'the split must not define a browser `require`');
});

// A NON-dual browser-iife split must emit exactly what it emitted before dual mode existed. The
// plan is framed for a browser script (`window.__<Name>Core`), the entry is never rewritten, and nothing
// in the emitted tree mentions the dual seam.
test('a non-dual browser-iife split emits no dual artifacts', { skip: FROZEN_V1_SKIP }, (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = 'public/js/iife-assign.js';
  write(path.join(dir, entry), read(path.join(FIXTURES, 'iife-assign.js')));
  write(path.join(dir, 'public', 'index.html'),
    `<!doctype html>\n<html><body>\n<script src="js/iife-assign.js?v=__CTM_ASSET_EPOCH__"></script>\n</body></html>\n`);

  legacyBrowserPlan(['plan', entry, '--out', 'plan.json', '--target', TARGET], dir);
  const plan = planOf(dir);
  assert.equal(plan.kind, 'browser-iife');
  split(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir);

  const treeDir = path.join(dir, 'tree');
  const manifest = JSON.parse(read(path.join(treeDir, 'lint', 'split-manifests', 'public-js-iife-assign.js.json')));
 // A non-dual manifest is exactly the pre-dual manifest -- no `dualMode` key, and `files` is
 // still every file the split wrote (the container page included), as tools/file-size-lint.js expects.
  assert.ok(!('dualMode' in manifest), 'a browser-only manifest carries no dual key');
  assert.ok(manifest.files.includes('public/index.html'), manifest.files.join(','));
  assert.ok(!manifest.files.includes(entry), 'the entry is never an emitted file for a browser script');
  assert.ok(!fs.existsSync(path.join(treeDir, entry)), 'a non-dual split never rewrites the entry');

  const core = read(path.join(treeDir, 'public/js/iife-assign/core.js'));
  assert.ok(core.includes('window.__MemdaSessionCore = { S: Object.create(null), parts: Object.create(null) };'), core);
  assert.ok(core.includes('// Design: file-size cap (docs/contributing/split-files.md).\n'), core.slice(0, 300));
  assert.doesNotMatch(core, /^\/\/ Design: .*(?:§|\b[A-Z]{1,2}-\d)/m);
  assert.ok(!core.includes('globalThis'), 'the non-dual core object is spelled `window.`');
  assert.ok(!core.includes('module.exports'), 'the non-dual core object re-exports nothing');
  for (const rel of manifest.files) {
    const text = read(path.join(treeDir, rel));
    assert.ok(!text.includes('globalThis.__'), rel);
    assert.ok(!text.includes('__module'), rel);
    assert.ok(!text.includes('__require'), rel);
  }
 // Every move file is the plain browser-iife wrapper around `window.__<Name>Core`. core.js is the namespace
 // object itself and the container page is the tag edit, so neither is a wrapper.
  for (const rel of manifest.files) {
    if (rel === manifest.state || rel === 'public/index.html') continue;
    assert.ok(read(path.join(treeDir, rel)).trimEnd().endsWith('})(window.__MemdaSessionCore);'), rel);
  }
});

// Lead decision: the block's own `createTerminal` is 4,183 lines, and no mechanical
// cut can help -- every byte of it is one function. That ONE shape is EMITTED and recorded in the
// manifest's `oversize` list instead of refusing the whole split. Nothing else buys the exemption: a part
// holding two over-long functions still refuses, because the planner can still move one of them.
function fatFunction(name, lines) {
  const rows = [`function ${name}() {`, '  let total = 0;'];
  while (rows.length < lines - 2) rows.push(`  total += ${rows.length};`);
  rows.push('  return total;', '}');
  return rows.join('\n');
}

function blockPage(body) {
  return `<!doctype html>\n<html><body>\n<script>\n${body}\n</script>\n</body></html>\n`;
}

// A hand-built plan for the block: the analyzer is the real one, the cut is stated, so the case isolates
// the emitter's cap rule instead of the planner's packing.
function inlinePlan(parts) {
  return {
    version: 1,
    entry: 'page.html',
    kind: 'html-inline',
    cap: 1500,
    layout: { dir: 'js/index', parts: 'parts', init: 'init', state: null },
    parts,
    init: [],
    state: { mutable: [], bound: [], pure: [] },
    refusals: [],
  };
}

test('a block part holding exactly one function longer than the cap is carried as oversize', () => {
  const source = blockPage(`${fatFunction('big', 1600)}\nfunction run() { return big(); }`);
  const model = analyze(source, { kind: 'html-inline', entry: 'page.html' });
  const plan = inlinePlan([
    { id: '01-big', alias: 'bigApi', names: ['big'] },
    { id: '02-run', alias: 'runApi', names: ['run'] },
  ]);
  const emitted = emitHtmlInline({ source, model, plan, planPath: 'plan.json' });
  const rel = 'js/index/fn-01-big.js';
  const lines = countLines(emitted.files.get(rel));
  assert.ok(lines > plan.cap, `${rel} is ${lines} lines, expected over ${plan.cap}`);
  assert.deepEqual(emitted.manifest.oversize, [{ file: rel, lines, name: 'big' }]);
  assert.ok(countLines(emitted.files.get('js/index/fn-02-run.js')) <= plan.cap, 'the other part is still capped');
});

test('two over-long functions in one block part are refused, never carried', () => {
  const source = blockPage(`${fatFunction('alpha', 900)}\n${fatFunction('beta', 900)}`);
  const model = analyze(source, { kind: 'html-inline', entry: 'page.html' });
  const plan = inlinePlan([{ id: '01-two', alias: 'twoApi', names: ['alpha', 'beta'] }]);
  assert.throws(
    () => emitHtmlInline({ source, model, plan, planPath: 'plan.json' }),
    (error) => error.code === 'emitted-over-cap' && /plan\.cap 1500/.test(error.message),
  );
});

// The composed `<dashboard-client>` source ships inside the create-memda payload, whose
// runtime-closure policy refuses any literal relative load that does not resolve to a contained payload
// file -- so the composition must come from the page's OWN tags plus `public/`, never from a repo-root
// helper. The tags are the manifest: after a split the block's code is the `js/index/...` files those
// tags name, in tag order, each prefixed with `// @@part <src>`.
test('the composed client source reads the page\'s own js/index tags, and is unchanged before a split', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = read(path.join(FIXTURES, 'inline.html'));
  write(path.join(dir, 'public', 'index.html'), fixture);
  const unsplit = readDashboardClientSource(dir);
  assert.ok(!unsplit.includes('// @@part '), 'an unsplit page composes with no part marker');

  split(['plan', 'public/index.html', '--out', 'plan.json', '--target', TARGET], dir);
  const plan = planOf(dir);
  split(['apply', '--plan', 'plan.json', '--dry-run', 'tree'], dir);
 // The dry-run tree IS the post-split tree: the page plus the files its tags name.
  fs.cpSync(path.join(dir, 'tree', 'public', 'js'), path.join(dir, 'public', 'js'), { recursive: true });
  fs.copyFileSync(path.join(dir, 'tree', 'public', 'index.html'), path.join(dir, 'public', 'index.html'));
  assert.ok(!read(path.join(dir, 'public', 'index.html')).includes('function greet('));

  const composed = readDashboardClientSource(dir);
  const emitted = fs.readdirSync(path.join(dir, 'public', 'js', 'index')).sort();
  const markers = [...composed.matchAll(/^\/\/ @@part (\S+)$/gm)].map((match) => match[1]);
  assert.deepEqual(markers, emitted.map((name) => `js/index/${name}`));
  for (const name of emitted) {
    const rel = `js/index/${name}`;
    assert.ok(composed.includes(`// @@part ${rel}\n${read(path.join(dir, 'public', rel))}`), rel);
  }
 // The moved code is back: the composition is a superset of the page, not a stub.
  assert.ok(composed.includes('function greet('));
  for (const part of plan.parts) for (const name of part.names) assert.match(composed, new RegExp(`function ${name}\\(`));
});

function v2Family(entry, source) {
  const { plan } = require('../tools/split-file/plan.js');
  const { sha256 } = require('../tools/split-file/emit-cjs.js');
  const model = analyze(source, { kind: 'browser-iife', entry });
  return { source, model, plan: plan(model, { entry, sourceSha256: sha256(source), target: 1000 }),
    planPath: `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.js$/, '')}.json` };
}

function v2Companion(text) {
  const { sha256 } = require('../tools/split-file/emit-cjs.js');
  return { text, sha256: sha256(text), mode: 0o644 };
}

test('browser v2: CLI ledger derivation receives the same complete family set as verification', t => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const families = [v2Family('public/js/one.js', '(function () { window.One = 1; })();\n'),
    v2Family('public/js/two.js', '(function () { window.Two = 2; })();\n')];
  const html = '<script src="js/one.js"></script>\n<script src="js/two.js"></script>';
  const { bindPlanCompanions } = require('../tools/split-file/browser-delivery');
  const companions = new Map([['public/index.html', v2Companion(html)]]);
  write(path.join(dir, 'public/index.html'), html);
  for (const family of families) {
    bindPlanCompanions(family.plan, companions);
    write(path.join(dir, family.plan.entry), family.source);
    write(path.join(dir, family.planPath), JSON.stringify(family.plan));
  }
  const calls = [];
  t.mock.method(require('../tools/split-file/ledgers'), 'applyLedgers', options => {
    calls.push(options); return { edits: [], manual: [], failures: [] };
  });
  const previous = process.cwd();
  try {
    process.chdir(dir);
    assert.equal(require('../tools/split-file').main(['apply', ...families.flatMap(f => ['--plan', f.planPath]), '--ledgers']), 0);
  } finally { process.chdir(previous); }
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.batchPlans, families.map(f => f.plan), 'count adapters must receive the complete authenticated cohort');
    assert.equal(call.originalSource, families.find(f => f.plan.entry === call.plan.entry).source);
  }
});

test('CLI manual ledger reports preserve legacy exits and browser v2 failures remain closed', t => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'entry.js'), ledger = path.join(dir, 'ledger.json');
  write(entry, 'module.exports = 1;\n');
  write(ledger, 'unchanged ledger\n');
  for (const [kind, version, expected] of [['cjs', 1, 0], ['node-test', 1, 0],
    ['node-test-shared', 1, 0], ['html-inline', 1, 0], ['browser-iife', 1, 0], ['browser-iife', 2, 3]]) {
    const plan = { kind, version, entry }, stdout = [], stderr = [];
    const emitter = kind === 'html-inline' ? require('../tools/split-file/emit-html-inline')
      : kind === 'browser-iife' ? require('../tools/split-file/emit-browser-iife')
        : kind === 'node-test' ? require('../tools/split-file/emit-node-test') : require('../tools/split-file/emit-cjs');
    const mocks = [
      t.mock.method(require('../tools/split-file/emit-cjs'), 'readPlan', () => ({ plan })),
      t.mock.method(emitter, 'runApply', () => ({ code: 0 })),
      t.mock.method(require('../tools/split-file/ledgers'), 'applyLedgers', () => ({ edits: [],
        manual: ['relocation requires a manual step'], failures: ['unsafe source', { path: 'ledger.json', verdict: 'MISMATCH' }] })),
      t.mock.method(process.stdout, 'write', text => { stdout.push(String(text)); return true; }),
      t.mock.method(process.stderr, 'write', text => { stderr.push(String(text)); return true; }),
    ];
    try {
      assert.equal(require('../tools/split-file').main(['apply', '--plan', 'fixture.json', '--ledgers', '--dry-run', dir]), expected, kind + version);
      assert.match(stdout.join(''), /manual: relocation requires a manual step/);
      assert.match(stdout.join(''), /ledgers: 0 edit\(s\), 1 manual step\(s\)/);
      assert.match(stderr.join(''), /ledger: unsafe source/);
      assert.match(stderr.join(''), /ledger: ledger.json MISMATCH/);
      assert.doesNotMatch(stderr.join(''), /undefined/);
      assert.equal(read(ledger), 'unchanged ledger\n');
    } finally { for (const mock of mocks.reverse()) mock.mock.restore(); }
  }
});

test('browser v2: one authentic batch composes both desktop owners and replaces only mobile renderer assets', () => {
  const { emitBrowserBatch } = require('../tools/split-file/emit-browser-iife.js');
  const { companionRegionSha256, browserGroupReplacement } = require('../tools/split-file/browser-delivery.js');
  assert.equal(typeof emitBrowserBatch, 'function');
  const a = v2Family('public/js/we.js', '(function () { window.WE = { value: 7 }; })();\n');
  const b = v2Family('public/js/mr.js', "(function () { const MR = { value: 8 }; window.MR = MR; globalThis.MR = MR; if (typeof module !== 'undefined') module.exports = MR; })();\n");
  const desktop = '<!-- before -->\n<script src="js/mr.js?v=DESKTOP"></script>\n<p>between</p>\n<script src="js/we.js?v=DESKTOP"></script>\n<!-- after -->';
  const mobile = '<script src="/js/mr.js?v=MOBILE"></script>\n';
  const sw = "const SHELL_ASSETS = [\n  '/other.js?v=MOBILE',\n  '/js/mr.js?v=MOBILE',\n];\nself.policy = 'unchanged';\n";
  const companions = new Map([['public/index.html', v2Companion(desktop)],
    ['public/m/index.html', v2Companion(mobile)], ['public/m/sw.js', v2Companion(sw)]]);
  const first = emitBrowserBatch({ families: [a, b], companions, root: REPO });
  const reverse = emitBrowserBatch({ families: [b, a], companions, root: REPO });
  assert.deepEqual([...first.files], [...reverse.files]);
  assert.deepEqual([...first.manifests], [...reverse.manifests]);
  for (const family of [a, b]) {
    const m = first.manifests.get(family.plan.entry);
    assert.equal(m.version, 2);
    assert.deepEqual(m.files, [family.plan.entry, ...m.browserFiles]);
    assert.ok(m.metadataFiles.includes(m.logical.recordPath));
 // The companion row pins the emitted delivery region, never the whole page: the digest is over
 // the exact group plus the recorded token and mode, and no whole-file digest is stored.
    const pageRow = m.companions.find(c => c.file === 'public/index.html');
    assert.equal(pageRow.inputSha256, undefined);
    assert.equal(pageRow.outputSha256, undefined);
    assert.equal(pageRow.regionSha256, companionRegionSha256(pageRow,
      browserGroupReplacement(m.browserFiles, 'public/index.html', m.entry, { absolute: false, indent: '', queryToken: 'v=DESKTOP' }, 'html')));
    assert.ok(first.files.get(family.plan.entry).startsWith(`// @split-browser-entry v2 ${m.entryRole}\n`));
    for (const file of m.browserFiles) assert.ok(first.files.get(family.plan.entry).includes(
      `// @split-browser-member ${path.posix.relative(path.posix.dirname(family.plan.entry), file)}\n`));
  }
  const page = first.files.get('public/index.html');
  assert.ok(page.startsWith('<!-- before -->\n'));
  assert.ok(page.includes('\n<p>between</p>\n'));
  assert.ok(page.endsWith('\n<!-- after -->'));
  assert.ok(!first.files.get('public/m/sw.js').includes("'/js/mr.js?v=MOBILE'"));
  assert.ok(first.files.get('public/m/sw.js').includes("'/other.js?v=MOBILE'"));
  assert.ok(first.files.get('public/m/sw.js').endsWith("self.policy = 'unchanged';\n"));
  assert.ok(!first.files.get('public/m/sw.js').includes('/we/'));
  assert.equal(companions.get('public/index.html').text, desktop, 'batch does not mutate authentic inputs');
});

// The companion pin binds only the region the split owns (the emitted delivery group) plus
// the recorded token and mode. An unrelated edit elsewhere in the page must not stale the pin; an
// edit to the owned group, the mode, or the recorded digest must still refuse with BR-COMPANION.
test('browser v2: companion recovery binds the owned delivery region, not the whole page', () => {
  const { emitBrowserBatch, browserGroupReplacement, recoverBrowserCompanions } = require('../tools/split-file/browser-delivery.js');
  const { sha256 } = require('../tools/split-file/emit-cjs.js');
  const family = v2Family('public/js/we.js', '(function () { window.WE = { value: 1 }; })();\n');
  const page = '<!-- leading -->\n<script src="js/we.js?v=DEV"></script>\n<p>between</p>\n<!-- trailing -->\n';
  const companions = new Map([['public/index.html', v2Companion(page)]]);
  const batch = emitBrowserBatch({ families: [family], companions, root: REPO });
  const manifest = batch.manifests.get(family.plan.entry);
  const emitted = batch.files.get('public/index.html');
  const group = browserGroupReplacement(manifest.browserFiles, 'public/index.html', manifest.entry,
    { absolute: false, indent: '', queryToken: 'v=DEV' }, 'html');
  const recover = (text, mode = 0o644) => recoverBrowserCompanions({
    manifests: [manifest], read: () => text, mode: () => mode }).get('public/index.html');
  assert.equal(emitted, page.replace('<script src="js/we.js?v=DEV"></script>', group));
  assert.deepEqual(recover(emitted), { text: page, sha256: sha256(page), mode: 0o644 });
 // An unrelated edit anywhere outside the owned region still recovers the exact original tag.
  const edited = emitted.replace('<!-- leading -->', '<!-- leading -->\n<!-- unrelated -->');
  assert.deepEqual(recover(edited), { text: page.replace('<!-- leading -->', '<!-- leading -->\n<!-- unrelated -->'),
    sha256: sha256(page.replace('<!-- leading -->', '<!-- leading -->\n<!-- unrelated -->')), mode: 0o644 });
 // Editing the owned group, its query token, the recorded mode or the recorded digest refuses.
  const shrink = emitted.replace(`</script>\n${group.split('\n').slice(1).join('\n')}`, '');
  assert.throws(() => recover(shrink), error => error.code === 'BR-COMPANION');
  assert.throws(() => recover(emitted.replaceAll('v=DEV', 'v=OTHER')), error => error.code === 'BR-COMPANION');
  assert.throws(() => recover(emitted, 0o755), error => error.code === 'BR-COMPANION');
  const tampered = { ...manifest,
    companions: manifest.companions.map(row => ({ ...row, regionSha256: sha256('tampered') })) };
  assert.throws(() => recoverBrowserCompanions({ manifests: [tampered], read: () => emitted, mode: () => 0o644 }),
    error => error.code === 'BR-COMPANION');
});

test('browser v2: unsupported/duplicate tags and stale companion identities refuse before publication', () => {
  const { emitBrowserBatch } = require('../tools/split-file/emit-browser-iife.js');
  assert.equal(typeof emitBrowserBatch, 'function');
  const family = v2Family('public/js/we.js', '(function () { window.WE = {}; })();\n');
  for (const attrs of ['async', 'defer', 'type="module"', 'integrity="hash"', 'src="js/we.js"']) {
    const text = `<script src="js/we.js" ${attrs}></script>`;
    assert.throws(() => emitBrowserBatch({ families: [family], root: REPO,
      companions: new Map([['public/index.html', v2Companion(text)]]) }), error => error.code === 'BR-ORDER');
  }
  const tag = '<script src="js/we.js"></script>';
  assert.throws(() => emitBrowserBatch({ families: [family], root: REPO,
    companions: new Map([['public/index.html', v2Companion(tag + tag)]]) }), error => error.code === 'BR-ORDER');
  assert.throws(() => emitBrowserBatch({ families: [family], root: REPO,
    companions: new Map([['public/index.html', { ...v2Companion(tag), sha256: 'stale' }]]) }),
  error => error.code === 'BR-COMPANION');
});

test('browser v2: physical wrappers preserve browser globals when window differs from globalThis', () => {
  const { emitBrowserBatch } = require('../tools/split-file/emit-browser-iife.js');
  assert.equal(typeof emitBrowserBatch, 'function');
  const source = "(function () { const MR = {}; MR.run = function run() { return 9; }; window.MR = MR; globalThis.MR = MR; if (typeof module !== 'undefined') module.exports = MR; })();\n";
  const family = v2Family('public/js/mr.js', source);
  const batch = emitBrowserBatch({ families: [family], root: REPO,
    companions: new Map([['public/index.html', v2Companion('<script src="js/mr.js"></script>')]]) });
  const vm = require('node:vm');
  const context = vm.createContext({ window: {} });
  const m = batch.manifests.get(family.plan.entry);
  for (const file of m.browserFiles) new vm.Script(batch.files.get(file), { filename: file }).runInContext(context);
  assert.equal(context.window.MR, context.MR);
  assert.equal(context.MR.run(), 9);
  assert.ok(m.functionOrigins.some(origin => origin.logicalName.endsWith('run')));
});

test('browser v2: explicit entry-cache deletion refreshes only owned physical children', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { emitBrowserBatch } = require('../tools/split-file/emit-browser-iife');
  const source = "(function () { const dep = typeof require === 'function' ? require('./dep') : null; const MR = { dep }; if (typeof window !== 'undefined') window.MR = MR; globalThis.MR = MR; if (typeof module !== 'undefined') module.exports = MR; })();\n";
  const family = v2Family('public/js/mr.js', source);
  const batch = emitBrowserBatch({ families: [family],
    companions: new Map([['public/index.html', v2Companion('<script src="js/mr.js"></script>')]]) });
  for (const [file, text] of batch.files) write(path.join(dir, file), text);
  write(path.join(dir, 'public/js/dep.js'), 'module.exports = { value: 1 };\n');
  write(path.join(dir, 'public/js/sibling.js'), 'module.exports = { value: 2 };\n');
  const probe = [
    'const assert = require("node:assert/strict");',
    'const entry = process.env.SPLIT_PROBE_ENTRY;',
    'const sibling = require(process.env.SPLIT_PROBE_SIBLING);',
    'const first = require(entry);',
    'assert.equal(first, require(entry));',
    'const dep = first.dep;',
    'delete require.cache[require.resolve(entry)];',
    'const fresh = require(entry);',
    'assert.notEqual(first, fresh);',
    'assert.equal(dep, fresh.dep);',
    'assert.equal(sibling, require(process.env.SPLIT_PROBE_SIBLING));',
    'const core = require(process.env.SPLIT_PROBE_CORE);',
    'assert.equal(core.S.__module, require.cache[require.resolve(entry)]);',
    'assert.equal(globalThis.MR, fresh);',
    'process.stdout.write("native cache boundaries PASS");',
  ].join('\n');
  const manifest = batch.manifests.get(family.plan.entry);
  const outcome = execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8', env: { ...process.env,
    SPLIT_PROBE_ENTRY: path.join(dir, family.plan.entry), SPLIT_PROBE_SIBLING: path.join(dir, 'public/js/sibling.js'),
    SPLIT_PROBE_CORE: path.join(dir, manifest.state) } });
  assert.equal(outcome, 'native cache boundaries PASS');
});

test('browser v2: namespace collisions and symlinks fail publication preflight without writes', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { preflightPublication } = require('../tools/split-file/browser-delivery');
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(dir, 'public'), 'dir');
  assert.throws(() => preflightPublication({ root: dir, files: new Map([['public/escape.js', 'code']]) }),
    error => error.code === 'BR-PATH');
  assert.deepEqual(fs.readdirSync(target), []);
  assert.throws(() => preflightPublication({ root: dir, files: new Map([['../escape.js', 'code']]) }),
    error => error.code === 'BR-PATH');
  write(path.join(dir, 'occupied.js'), 'original');
  assert.throws(() => preflightPublication({ root: dir, files: new Map([['occupied.js', 'code']]) }),
    error => error.code === 'BR-PATH');
  assert.equal(read(path.join(dir, 'occupied.js')), 'original');
});

// Derives only the policy description of a canonical, original-proven literal move.
function browserClosureFixture(t, expression = "require('./dep')") {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = `(function () { const dep = typeof require === 'function' ? ${expression} : null; function value() { return dep; } const MR = { dep, value }; globalThis.MR = MR; if (typeof module !== 'undefined') module.exports = MR; })();\n`;
  const family = v2Family('public/js/mr.js', source);
  const peer = v2Family('public/js/peer.js', '(function () { window.Peer = 1; })();\n');
  const { bindPlanCompanions, emitBrowserBatch } = require('../tools/split-file/browser-delivery');
  const companions = new Map([['public/index.html', v2Companion('<script src="js/mr.js"></script>\n<script src="js/peer.js"></script>')]]);
  const families = [family, peer];
  for (const item of families) bindPlanCompanions(item.plan, companions);
  const batch = emitBrowserBatch({ families, companions });
  for (const [file, text] of batch.files) write(path.join(dir, file), text);
  for (const item of families) write(path.join(dir, item.planPath), JSON.stringify(item.plan));
  write(path.join(dir, 'public/js/dep.js'), 'module.exports = 7;\n');
  write(path.join(dir, 'public/js/old.js'), 'module.exports = function (name) { return require(name); };\n');
  write(path.join(dir, 'public/js/old-contract.js'), "const load = require; module.exports = load('fixture-package');\n");
  write(path.join(dir, PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/agent')], 'runtime', 'evaluation-assets.json'), JSON.stringify({ version: 1, catalogs: [], fixtureFiles: [] }));
  const C = require('../tools/split-file/runtime-closure-check').CLOSURE_INTERNALS;
  const acorn = require('acorn');
  const sites = file => C.collectLoaderSites(C.parseModuleSource(acorn, read(path.join(dir, file)), file), file).sites;
  const oldSite = sites('public/js/old.js')[0];
  const old = { file: oldSite.file, kind: oldSite.kind, expressionAstSha256: oldSite.expressionAstSha256,
    occurrence: oldSite.occurrence, classification: 'bounded_bundled_targets', targets: ['public/js/dep.js'],
    packages: null, packagesDeclaredAt: null, searchRoots: null, inputOrigin: null,
    authority: 'existing reviewed fixture', rationale: 'pre-existing bounded fixture', bindingPaths: ['public/js/old.js'] };
  const contractSite = sites('public/js/old-contract.js')[0];
  const oldContract = { ...old, file: contractSite.file, kind: contractSite.kind,
    expressionAstSha256: contractSite.expressionAstSha256, occurrence: contractSite.occurrence,
    classification: 'optional_undeclared_runtime_capability_probe', targets: null, packages: ['fixture-package'],
    publicRoot: null, installAnchor: null, bindingPaths: [contractSite.file] };
  const policyRel = path.posix.join(PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/installer')], 'lib', 'runtime-closure-policy.json');
  const policy = { schemaVersion: 1, fixtureManifest: path.posix.join(PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/agent')], 'runtime', 'evaluation-assets.json'),
    developerExclusions: ['private/tool.js'], dynamicSites: [old], loaderContracts: [oldContract],
    sourceBindings: Object.fromEntries(['public/js/old.js', 'public/js/old-contract.js'].map(file => [file, v2Companion(read(path.join(dir, file))).sha256])),
    discoveryInventories: [], absentTargetDispositions: [] };
  write(path.join(dir, policyRel), JSON.stringify(policy, null, 2) + '\n');
  const manifest = batch.manifests.get(family.plan.entry);
  const apply = (options = {}) => require('../tools/split-file/ledgers').applyLedgers({
    repoRoot: dir, plan: family.plan, manifest, originalSource: source,
    batchPlans: families.map(item => item.plan), countBaselineLints: [], ...options });
  const check = () => require('../tools/split-file/runtime-closure-check').checkRuntimeClosure({ payloadRoot: dir, policyPath: path.join(dir, policyRel) });
  return { dir, source, family, peer, batch, manifest, apply, policy, policyRel, C, sites, check,
    raw: () => read(path.join(dir, policyRel)), document: () => JSON.parse(read(path.join(dir, policyRel))) };
}

test('browser v2: canonical literal moves gain exact bounded records and bind the whole loader cohort', t => {
  const f = browserClosureFixture(t, "require('./dep') + require('./dep')");
  const before = f.document();
  const callers = f.manifest.browserFiles.flatMap(file => f.sites(file).filter(site => site.kind === 'alias-require'));
  assert.equal(callers.length, 2);
  assert.deepEqual(callers.map(site => site.occurrence), [1, 2]);
  assert.ok(callers.every(site => !before.dynamicSites.some(row => row.file === site.file)), 'regression: aliases initially have no policy record');
  assert.throws(f.check, /unreviewed contract loader alias-require/, 'unchanged checker refuses the original gap');
  const outcome = f.apply();
  assert.deepEqual(outcome.failures, []);
  assert.deepEqual(outcome.manual, []);
  const after = f.document();
  assert.deepEqual(after.dynamicSites.slice(0, before.dynamicSites.length), before.dynamicSites);
  for (const field of Object.keys(before).filter(key => !['sourceBindings', 'dynamicSites'].includes(key))) {
    assert.deepEqual(after[field], before[field], field);
  }
  assert.equal(after.dynamicSites.length, before.dynamicSites.length + callers.length);
  for (const [index, site] of callers.entries()) {
    const record = after.dynamicSites[before.dynamicSites.length + index];
    assert.deepEqual(Object.keys(record).sort(), Object.keys(before.dynamicSites[0]).sort());
    assert.equal(record.file, site.file);
    assert.equal(record.kind, 'alias-require');
    assert.equal(record.expressionAstSha256, site.expressionAstSha256);
    assert.equal(record.occurrence, site.occurrence);
    assert.equal(record.classification, 'bounded_bundled_targets');
    assert.deepEqual(record.targets, ['public/js/dep.js'], 'target resolves relative to the original entry');
    for (const field of ['packages', 'packagesDeclaredAt', 'searchRoots', 'inputOrigin']) assert.equal(record[field], null);
    const glue = [...f.batch.manifests.values()].flatMap(m => m.files);
    assert.deepEqual(record.bindingPaths, [...new Set(glue)].sort());
    for (const file of record.bindingPaths) assert.equal(after.sourceBindings[file], v2Companion(read(path.join(f.dir, file))).sha256, file);
  }
  assert.equal(after.sourceBindings['public/js/old.js'], before.sourceBindings['public/js/old.js']);
  f.C.validatePolicy(after, f.dir);
  assert.equal(f.check().contractSites, before.dynamicSites.length + before.loaderContracts.length + callers.length);
  const once = f.raw();
  assert.deepEqual(f.apply().failures, []);
  assert.equal(f.raw(), once, 'repeat derives identical bytes and no duplicate records');
});

test('browser v2: unproved origins, tampered loader glue and changed alias sites refuse without policy writes', t => {
  for (const tamper of ['source', 'entry', 'core', 'caller', 'new-site', 'record', 'origin', 'peer', 'policy-target', 'missing-binding', 'excluded-target', 'version']) {
    const f = browserClosureFixture(t);
    const caller = f.manifest.browserFiles.find(file => f.sites(file).some(site => site.kind === 'alias-require'));
    let options = {};
    if (tamper === 'source') options = { originalSource: f.source.replace("'./dep'", "'./other'") };
    if (tamper === 'entry') write(path.join(f.dir, f.family.plan.entry), read(path.join(f.dir, f.family.plan.entry)).replace('C.S.__require = require', 'C.S.__require = other'));
    if (tamper === 'core') {
      const recordPath = f.manifest.logical.recordPath;
      const core = read(path.join(f.dir, f.manifest.state)).replace('S: Object.create(null)', 'S: { __require: other }');
      write(path.join(f.dir, f.manifest.state), core);
 // Even a matching self-declared skeleton digest cannot authenticate changed core glue.
      const record = JSON.parse(read(path.join(f.dir, recordPath)));
      const skeleton = core.slice(0, core.indexOf('/* @split-preamble-begin */') + '/* @split-preamble-begin */'.length)
        + core.slice(core.indexOf('/* @split-preamble-end */'), core.indexOf('/* @split-trailer-begin */') + '/* @split-trailer-begin */'.length)
        + core.slice(core.indexOf('/* @split-trailer-end */'));
      record.coreSkeletonSha256 = v2Companion(skeleton).sha256;
      write(path.join(f.dir, recordPath), JSON.stringify(record));
    }
    if (tamper === 'caller') write(path.join(f.dir, caller), read(path.join(f.dir, caller)).replace("S.__require('./dep')", "S.__require('./other')"));
    if (tamper === 'new-site') write(path.join(f.dir, caller), read(path.join(f.dir, caller)) + "S.__require('./dep');\n");
    if (tamper === 'record') {
      const record = JSON.parse(read(path.join(f.dir, f.manifest.logical.recordPath)));
      record.statements[0].originalRange = [99, 99];
      write(path.join(f.dir, f.manifest.logical.recordPath), JSON.stringify(record));
    }
    if (tamper === 'origin') options = { manifest: { ...f.manifest, functionOrigins: [] } };
    if (tamper === 'version') options = { manifest: { ...f.manifest, version: 1 } };
    if (tamper === 'peer') write(path.join(f.dir, f.batch.manifests.get(f.peer.plan.entry).state), 'changed peer core\n');
    if (tamper === 'missing-binding') fs.unlinkSync(path.join(f.dir, 'public/js/old.js'));
    if (tamper === 'excluded-target') {
      const policy = f.document(); policy.developerExclusions.push('public/js/dep.js');
      write(path.join(f.dir, f.policyRel), JSON.stringify(policy, null, 2) + '\n');
    }
    if (tamper === 'policy-target') {
      assert.deepEqual(f.apply().failures, []);
      const policy = f.document(); policy.dynamicSites.at(-1).targets = ['public/js/old.js'];
      write(path.join(f.dir, f.policyRel), JSON.stringify(policy, null, 2) + '\n');
    }
    const before = f.raw();
    const outcome = f.apply(options);
    assert.ok(outcome.failures.some(row => /BR.*L8|L8.*BR/.test(typeof row === 'string' ? row : row.verdict)), tamper);
    assert.equal(f.raw(), before, `${tamper}: zero partial policy mutation`);
    assert.ok(!outcome.edits.some(row => row.path === f.policyRel), tamper);
  }
});

test('browser v2: dynamic, alias, missing, private, node_modules and escaping original targets stay refused', t => {
  for (const expression of ["require(name)", "require('./dep') + require(name)", "(require)('./missing')", "require('../../private/dep')",
    "require('../../outside')", "require('../../../escape')", "require('./node_modules/pkg')",
    "require('node:fs')", "require('./dep', extra)", "((r) => r('./dep'))(require)",
    "(() => { const load = require; return load('./dep'); })()" ]) {
    const f = browserClosureFixture(t, expression);
    write(path.join(f.dir, 'private/dep.js'), 'module.exports = 1;\n');
    write(path.join(f.dir, 'outside.js'), 'module.exports = 1;\n');
    write(path.join(f.dir, 'public/js/node_modules/pkg.js'), 'module.exports = 1;\n');
    const before = f.raw();
    const outcome = f.apply();
    assert.ok(outcome.failures.length, expression);
    assert.equal(f.raw(), before, expression);
  }
  const f = browserClosureFixture(t);
  fs.unlinkSync(path.join(f.dir, 'public/js/dep.js'));
  fs.symlinkSync(path.join(f.dir, 'public/js/old.js'), path.join(f.dir, 'public/js/dep.js'));
  const before = f.raw();
  assert.ok(f.apply().failures.length, 'linked target is refused');
  assert.equal(f.raw(), before);
});

test('browser function derivation parses identical physical text once per pass and observes later edits', t => {
  const { emitBrowserBatch } = require('../tools/split-file/emit-browser-iife');
  const { deriveFunctionRelocations } = require('../tools/split-file/function-origins');
  const source = '(function () {\n' + Array.from({ length: 12 }, (_, i) =>
    `function f${i}() { return 7; }\n`).join('') + 'window.X = { f0, f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11 };\n})();\n';
  const family = v2Family('public/js/parse-work.js', source);
  const batch = emitBrowserBatch({ families: [family], companions: new Map([
    ['public/index.html', v2Companion('<script src="js/parse-work.js?v=EPOCH"></script>\n')],
  ]), root: REPO });
  const manifest = batch.manifests.get(family.plan.entry), acorn = require('acorn');
  const parse = acorn.parse, calls = new Map();
  t.mock.method(acorn, 'parse', (text, ...args) => {
    calls.set(text, (calls.get(text) || 0) + 1);
    return parse(text, ...args);
  });
  const options = { ...family, manifest, files: batch.files, baseline: { functions: {} } };
  assert.deepEqual(deriveFunctionRelocations(options).refusals, []);
  const file = manifest.browserFiles.find(member => batch.files.get(member).includes('function f0('));
  assert.ok(file, 'exercise a physical file holding several authored functions');
  const text = batch.files.get(file);
  assert.ok(calls.get(text) <= 4, `same physical text was parsed ${calls.get(text)} times`);
  const changed = new Map(batch.files);
  changed.set(file, text.replace('return 7;', 'return 8;'));
  assert.notEqual(changed.get(file), text, 'the later read really changes authored behavior');
  const later = deriveFunctionRelocations({ ...options, files: changed });
  assert.ok(later.refusals.some(row => /body-origin mismatch/.test(row.detail)),
    'an earlier derivation cannot conceal changed bytes on a later invocation');
  let reads = 0;
  const during = deriveFunctionRelocations({ ...options, files: member => {
    if (member !== file) return batch.files.get(member);
    return ++reads === 1 ? text : changed.get(file);
  } });
  assert.ok(reads > 2, 'physical source readers remain fresh inside the invocation');
  assert.ok(during.refusals.some(row => /body-origin mismatch/.test(row.detail)),
    'a content-keyed parse result cannot hide a later read with changed bytes');
});

test('desktop head mobile redirect keeps synchronous order and navigation behavior', () => {
  const vm = require('node:vm');
  const html = read(path.join(REPO, PROJECT_DIRS.ctm, 'public/index.html'));
  const src = '/js/core/mobile-home-screen-root.js?v=__CTM_ASSET_EPOCH__';
  const tag = `<script src="${src}"></script>`;
  assert.equal(html.split(tag).length, 2, 'one classic served script in the original position');
  assert.ok(html.indexOf('window.__ctmBootErrors') < html.indexOf(tag));
  assert.ok(html.indexOf(tag) < html.indexOf('function initCtmThemeBootstrap'));
  const code = read(path.join(REPO, PROJECT_DIRS.ctm, 'public/js/core/mobile-home-screen-root.js'));
  const cases = [
    [{ userAgent: 'iPhone' }, '/m/#status'],
    [{ userAgent: 'Android', pathname: '/index.html', hash: '#session=alpha%2Fbeta' }, '/m/#agent/alpha%2Fbeta'],
    [{ userAgent: 'iPad', hash: '#agents/current' }, '/m/#agents/current'],
    [{ userAgent: 'iPhone', search: '?desktop=1' }, null],
    [{ userAgent: 'iPhone', pathname: '/nested/' }, null],
    [{ userAgent: 'iPhone', hash: '#session=%' }, null],
    [{ standalone: true, narrow: true }, '/m/#status'],
    [{ narrow: true }, null],
    [{}, null],
    [{ userAgent: 'iPhone', unavailableMedia: true }, null],
  ];
  for (const [input, expected] of cases) {
    const navigations = [];
    const window = { matchMedia(query) {
      if (input.unavailableMedia) throw new Error('unavailable media fixture');
      return { matches: query.includes('display-mode') ? input.standalone === true : input.narrow === true };
    } };
    vm.runInNewContext(code, { window, URLSearchParams,
      navigator: { standalone: input.standalone, userAgent: input.userAgent || '' },
      location: { pathname: input.pathname || '/', search: input.search || '', hash: input.hash || '',
        replace(value) { navigations.push(value); } } });
    assert.deepEqual(navigations, expected === null ? [] : [expected], JSON.stringify(input));
  }
});

test('dashboard source captures the exact new served module and observes same-mtime edits', t => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const relative = 'public/js/core/mobile-home-screen-root.js';
  const code = read(path.join(REPO, PROJECT_DIRS.ctm, relative));
  write(path.join(dir, 'public/index.html'), '<script src="/js/core/mobile-home-screen-root.js?v=epoch"></script>\n');
  write(path.join(dir, relative), code);
  const before = readDashboardClientSource(dir), stat = fs.statSync(path.join(dir, relative));
  assert.ok(before.includes(code), 'the existing logical reader includes the real helper bytes');
  const changed = code.replace("var nextHash = '#status';", "var nextHash = '#agents';");
  assert.notEqual(changed, code);
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(code));
  write(path.join(dir, relative), changed);
  fs.utimesSync(path.join(dir, relative), stat.atime, stat.mtime);
  const after = readDashboardClientSource(dir);
  assert.notEqual(after, before, 'captured content, not mtime or size, invalidates the source');
  assert.ok(after.includes(changed));
});
