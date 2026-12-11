'use strict';

// Covers:
// tools/logical-source.js: readLogicalSource / readLogicalSourceMasked / manifestFor /
// entryDigests / repoRoot against a TEMP repo root (nothing is ever written
// under this repo's lint/split-manifests/).
// The NORMALIZED view: the four surface rewrites (`S.<bound>` dropped, the
// `<alias>.` cross-part prefix dropped, a rebased relative require re-expressed against
// the entry's directory, and a `S.<name> = ` init statement restored to its `const`),
// driven by lint/split-plans/<slug>.json. The fixture files below are the EMITTED form of
// the entry, so each of the four sites is present exactly once and a pin written against
// the pre-split spelling matches the normalized view and misses the raw one.
// tools/source-pin-lint.js resolves a `<logical:<entry>>` target through the manifest and
// reports `missing-target` (exit 2) when the manifest is absent.
// The slice-helper half lives in packages/ctm/tests/source-slice-logical.test.js,
// which needs the CTM project context.

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'logical-source');
const PIN_LINT_BIN = path.join(REPO_ROOT, 'tools', 'source-pin-lint.js');
const {
  readLogicalSource, readLogicalSourceMasked, manifestFor, planFor, planPathFor, planSlug, entryDigests, repoRoot,
  writePositions, positionsPathFor,
} = require('../tools/logical-source.js');

const ENTRY = 'app/entry.js';
// The fixture is the splitter's OWN output for tests/fixtures/logical-source/original.js
// (`split-file.js plan app/entry.js` + `apply --dry-run`), copied verbatim: the loader, the state
// file, one part and one init file, plus the plan and manifest it wrote.
const STATE = 'app/entry/state.js';
const PART = 'app/entry/parts/01-moved-fn.js';
const INIT = 'app/entry/init/01.js';
const ORIGINAL = fs.readFileSync(path.join(FIXTURE_DIR, 'original.js'), 'utf8');
const COMMENT_SENTINEL = 'SPLIT_SENTINEL_ONLY_IN_COMMENT';
const STRING_SENTINEL = 'SPLIT_SENTINEL_ONLY_IN_STRING';

test('browser v2: missing logical provenance refuses instead of returning raw browser members', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logical-browser-v2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = 'public/js/owner.js';
  const member = 'public/js/owner/core.js';
  const manifest = {
    version: 2, kind: 'browser-iife', entry, entryRole: 'browser-identity',
    files: [entry, member], browserFiles: [member], companions: [],
    planSha256: 'fixture-plan', functionOrigins: [],
  };
  fs.mkdirSync(path.join(root, 'lint/split-manifests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public/js/owner'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lint/split-manifests/public-js-owner.js.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, entry), '// browser identity\n');
  fs.writeFileSync(path.join(root, member), 'window.__OwnerCore = {};\n');
  assert.throws(() => readLogicalSource(entry, { root }),
    error => error.code === 'BR-LOGICAL', 'v2 provenance is mandatory even when every JS member exists');
});

test('browser v2 logical-read edges bind exact metadata and avoid redundant reader wildcard headers', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-v2-inputs-'));
  t.after(() => cleanup(root));
  const { analyze } = require('../tools/split-file/analyze');
  const { plan } = require('../tools/split-file/plan');
  const { emitBrowserBatch } = require('../tools/split-file/browser-delivery');
  const { expandLogicalReadEdges } = require('../tools/test-impact-graph-logical');
  const entry = 'public/js/owner.js', source = '(function () { function value() { return 7; } window.Owner = value; })();\n';
  const model = analyze(source, { entry, kind: 'browser-iife' });
  const planned = plan(model, { entry, sourceSha256: sha256(source) });
  const html = '<script src="js/owner.js"></script>';
  const batch = emitBrowserBatch({ families: [{ source, model, plan: planned }],
    companions: new Map([['public/index.html', { text: html, sha256: sha256(html), mode: 0o644 }]]) });
  for (const [file, text] of [...batch.files, [planPathFor(entry), JSON.stringify(planned)]]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text);
  }
  const manifest = batch.manifests.get(entry), reader = 'tests/reader.test.js';
  const graph = { readEdges: new Map(), readReverse: new Map() };
  const records = { [reader]: { logicalReads: [entry] } };
  expandLogicalReadEdges(graph, [{ relPath: reader }], records, root);
  assert.deepEqual([...graph.readEdges.get(reader)].sort(), [...manifest.files, ...manifest.metadataFiles,
    planPathFor(entry), 'lint/split-manifests/public-js-owner.js.json'].sort());
  const direct = `// @test-inputs: ../${entry} ../public/js/owner/\nreadLogicalSource('${entry}');\n`;
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true }); fs.writeFileSync(path.join(root, reader), direct);
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests-integration/opaque.js'), `// @test-inputs: ../${entry}\nmodule.exports = file => file;\n`);
  const outcome = require('../tools/split-file/ledgers').applyLedgers({ plan: planned, manifest, originalSource: source,
    repoRoot: root, countBaselineLints: [] });
  assert.deepEqual(outcome.failures, []);
  assert.equal(fs.readFileSync(path.join(root, reader), 'utf8'), `// @test-inputs: ../${entry}\nreadLogicalSource('${entry}');\n`);
  assert.ok(fs.readFileSync(path.join(root, 'tests-integration/opaque.js'), 'utf8').includes('../public/js/owner/'), 'opaque readers retain explicit member-directory coverage');
  const { loadOrBuildGraph } = require('../tools/test-impact-graph');
  const blobShas = () => {
    const result = new Map();
    const visit = dir => { for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) visit(file);
      else { const bytes = fs.readFileSync(file); result.set(path.relative(root, file),
        crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')); }
    } };
    visit(root); return result;
  };
  const options = { roots: ['tests'], cachePath: path.join(root, 'graph-cache.json'), blobShaMapImpl: blobShas };
  assert.equal(loadOrBuildGraph(root, options).reparsed, 1);
  const cached = loadOrBuildGraph(root, options);
  assert.equal(cached.fromCache, 1, 'unchanged parse records are reusable without changing their schema/version');
  assert.ok(cached.graph.readEdges.get(reader).has(manifest.logical.recordPath), 'fresh exact metadata edges are assembled on a cache hit');
  fs.unlinkSync(path.join(root, manifest.logical.recordPath));
  assert.throws(() => expandLogicalReadEdges({ readEdges: new Map(), readReverse: new Map() }, [{ relPath: reader }], records, root),
    error => error.code === 'BR-LOGICAL', 'broken v2 provenance cannot silently reduce selection/cache inputs');
  assert.throws(() => loadOrBuildGraph(root, options), error => error.code === 'BR-LOGICAL',
    'a cached test record cannot hide deleted provenance');
});

test('browser header coverage follows portable native dirname reads and refuses a shadowed path binding', t => {
  const { browserHeaderHasLogicalCoverage } = require('../tools/split-file/ledgers-browser-pins');
  const { parseFile } = require('../tools/test-impact-graph');
  const logical = require('../tools/logical-source');
  t.mock.method(logical, 'manifestFor', () => null);
  const entry = 'client/public/js/owner.js', rel = 'client/tests/owner.test.js';
  const context = { entry, manifest: { version: 2, kind: 'browser-iife' } };
  const source = "const path = require('node:path');\nreadLogicalSource(path.join(__dirname, '..', 'public', 'js', 'owner.js'));\n";
  assert.deepEqual(parseFile(rel, source).logicalReads, [entry]);
  assert.equal(browserHeaderHasLogicalCoverage(context, rel, source), true);
  const shadow = "const path = require('node:path');\nfunction local(path) { readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'owner.js')); }\n";
  assert.equal(parseFile(rel, shadow).scanError, null);
  assert.equal(browserHeaderHasLogicalCoverage(context, rel, shadow), false);
  assert.equal(browserHeaderHasLogicalCoverage(context, rel, source.replace("require('node:path')", 'unknownPath()')), false);
  assert.equal(browserHeaderHasLogicalCoverage(context, rel, source.replace('const path =', 'const __dirname = "elsewhere"; const path =')), false);
  for (const mutation of [
    source + 'function require(name) { return name; }\n',
    source + 'path.join = other;\n',
    source + 'for (path of paths) {}\n',
    source.replace("require('node:path')", "require('node:path', other)"),
    source + 'const Holder = class path {};\n',
  ]) assert.equal(browserHeaderHasLogicalCoverage(context, rel, mutation), false);
});

// The four SURFACE rewrites, each as the PRE-split spelling a pin was written against plus the
// emitted text the rewrite produced. The fixture holds one of each.
const PRE_SPLIT_PATTERNS = [
  { rule: 'state prefix', pattern: 'approval\\.scale\\(scaleBase, partLabel\\);', emitted: 'approval.scale(S.scaleBase, partLabel);' },
  { rule: 'cross-part alias', pattern: 'scaled: movedFn\\(2\\)', emitted: 'scaled: pmovedFn.movedFn(2)' },
  { rule: 'rebased require', pattern: "require\\('\\./lib/api/approval-delivery-action'\\)", emitted: "require('../../lib/api/approval-delivery-action')" },
  { rule: 're-declaration', pattern: 'const cfg = \\{ marker: INIT_MARKER', emitted: 'S.cfg = { marker: INIT_MARKER' },
];

// A temp repo root: `.gitattributes` (so repoRoot-shaped walks terminate here), the fixture
// manifest under lint/split-manifests/ and the fixture plan under lint/split-plans/ (its
// slug: `app/entry.js` -> `app-entry.json`), with the fixture entry/part/init files laid out at
// the paths the manifest names. `nonce` keeps two temp repos' entry TEXT distinct, so the helper
// caches in the CTM project's sibling cannot shadow a later fixture's result.
function makeTempRepo({ withManifest = true, withPlan = true, nonce = crypto.randomBytes(6).toString('hex') } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logical-source-'));
  fs.writeFileSync(path.join(root, '.gitattributes'), '# temp fixture repo root\n');
  fs.cpSync(path.join(FIXTURE_DIR, 'app'), path.join(root, 'app'), { recursive: true });
  const entryText = `${fs.readFileSync(path.join(FIXTURE_DIR, 'app', 'entry.js'), 'utf8')}// fixture nonce: ${nonce}\n`;
  fs.writeFileSync(path.join(root, ENTRY), entryText);
  if (withManifest) {
    fs.mkdirSync(path.join(root, 'lint', 'split-manifests'), { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_DIR, 'manifest-fixture.json'), path.join(root, 'lint', 'split-manifests', `${planSlug(ENTRY)}.json`));
  }
  if (withPlan) {
    fs.mkdirSync(path.join(root, 'lint', 'split-plans'), { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_DIR, 'plan-fixture.json'), path.join(root, 'lint', 'split-plans', `${planSlug(ENTRY)}.json`));
  }
  return { root, entryText };
}

function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

test('readLogicalSource returns the // @@part-marked concatenation in manifest files order', () => {
  const { root } = makeTempRepo();
  try {
 // Each chunk is newline-terminated even when the emitted file is not (an init file without an
 // exports footer ends at its last statement's final byte).
    const expected = [ENTRY, STATE, PART, INIT].map((file) => {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      return `// @@part ${file}\n${text.endsWith('\n') ? text : `${text}\n`}`;
    }).join('');
 // The RAW view, byte for byte what the manifest lists -- this is what `verify` keeps reading.
    const logical = readLogicalSource(ENTRY, { root, normalized: false });
    assert.equal(logical, expected);
    assert.ok(logical.startsWith(`// @@part ${ENTRY}\n// Split entry loader`), 'manifest order: the loader comes first');
    assert.ok(logical.indexOf('function movedFn(') < logical.indexOf('S.cfg = '),
      'manifest files order is load order: parts before init files');
 // The normalized view leaves the two generated files out (neither held a pre-split statement).
    const normalized = readLogicalSource(ENTRY, { root });
    assert.ok(!normalized.includes('Split entry loader') && !normalized.includes('Object.create(null)'));
    assert.ok(!normalized.includes(`// @@part ${ENTRY}`) && !normalized.includes(`// @@part ${STATE}`));
  } finally { cleanup(root); }
});

test('readLogicalSource throws `no split manifest for <entry>` when no manifest names it', () => {
  const { root } = makeTempRepo({ withManifest: false, withPlan: false });
  try {
    assert.throws(() => readLogicalSource(ENTRY, { root }), new Error(`no split manifest for ${ENTRY}`));
    assert.throws(() => readLogicalSource('packages/ctm/server.js', { root }), /no split manifest for packages\/ctm\/server\.js/);
  } finally { cleanup(root); }
});

test('manifestFor returns the parsed manifest for a known entry and null otherwise', () => {
  const { root } = makeTempRepo();
  try {
    const manifest = manifestFor(ENTRY, { root });
    assert.equal(manifest.entry, ENTRY);
    assert.equal(manifest.kind, 'cjs');
    assert.deepEqual(manifest.files, [ENTRY, STATE, PART, INIT]);
    assert.equal(manifest.names.movedFn, PART);
    assert.equal(manifestFor('packages/ctm/server.js', { root }), null, 'an unknown entry has no manifest');
  } finally { cleanup(root); }
});

test('manifestFor is null on a tree with no lint/split-manifests directory at all', () => {
  const { root } = makeTempRepo({ withManifest: false, withPlan: false });
  try {
    assert.equal(manifestFor(ENTRY, { root }), null);
  } finally { cleanup(root); }
});

test('planFor reads lint/split-plans/<slug>.json and is null on a tree without one', () => {
  const withPlan = makeTempRepo();
  const withoutPlan = makeTempRepo({ withPlan: false });
  try {
    assert.equal(planSlug(ENTRY), 'app-entry');
    const plan = planFor(ENTRY, { root: withPlan.root });
    assert.equal(plan.entry, ENTRY);
    assert.deepEqual(plan.state.bound, ['cfg', 'exported', 'parseApproval', 'scaleApproval', 'scaleBase']);
    assert.deepEqual(plan.state.mutable, ['retryCount']);
    assert.deepEqual(plan.state.pure, ['INIT_MARKER', 'partLabel'], 'pure consts in declaration order (the reassembly relies on it)');
    assert.equal(plan.parts[0].alias, 'pmovedFn');
    assert.equal(planFor(ENTRY, { root: withoutPlan.root }), null);
  } finally { cleanup(withPlan.root); cleanup(withoutPlan.root); }
});

// The plan path is spelled ONCE, here, and exported so
// tools/check-isolated-commit.js can stop carrying its own copy of the slug rule. The `index.html`
// case is the one that proves the slug rule cannot be inferred from the manifest's file name
// (the manifest is `...-index.html.json`, the plan is `...-index.json`).
test('planPathFor spells the repo-relative plan path the commit checker stages', () => {
  const { planPathFor: commitPlanPathFor } = require('../tools/check-isolated-commit.js');
  assert.equal(planPathFor(ENTRY), 'lint/split-plans/app-entry.json');
  assert.equal(planPathFor('packages/ctm/server.js'), 'lint/split-plans/packages-ctm-server.json');
 // The index.html plan is the server.js plan's project prefix + `public-index.json`: the extension is dropped
 // (not `...-index.html.json`), derived from the server line so no literal project slug is spelled twice.
  assert.equal(planPathFor('packages/ctm/public/index.html'), planPathFor('packages/ctm/server.js').replace(/server\.json$/, 'public-index.json'));
  assert.equal(planPathFor(ENTRY), path.posix.join('lint', 'split-plans', `${planSlug(ENTRY)}.json`));
  for (const entry of [ENTRY, 'packages/ctm/server.js', 'packages/ctm/public/index.html', 'app/entry.test.js']) {
    assert.equal(planPathFor(entry), commitPlanPathFor(entry), `the two spellings must agree for ${entry}`);
  }
});

test('readLogicalSourceMasked masks the part bodies but keeps their code', () => {
  const { root } = makeTempRepo();
  try {
    const logical = readLogicalSource(ENTRY, { root, normalized: false });
    const masked = readLogicalSourceMasked(ENTRY, { root, normalized: false });
    assert.equal(masked.length, logical.length, 'masking preserves offsets');
    assert.ok(masked.includes('function movedFn('), 'code is untouched by the mask');
    assert.ok(logical.includes(COMMENT_SENTINEL) && !masked.includes(COMMENT_SENTINEL), 'comment contents are masked');
    assert.ok(logical.includes(STRING_SENTINEL) && !masked.includes(STRING_SENTINEL), 'string contents are masked');

    const normalizedMasked = readLogicalSourceMasked(ENTRY, { root });
    assert.equal(normalizedMasked.length, readLogicalSource(ENTRY, { root }).length, 'the default view is masked too');
    assert.ok(!normalizedMasked.includes(COMMENT_SENTINEL) && !normalizedMasked.includes(STRING_SENTINEL));
  } finally { cleanup(root); }
});

// tools/lib/lint-mask.js memoizes its pure transform per option set, so the lint corpus
// stops re-masking the same source file over and over. The memo must be invisible (a hit returns
// the exact bytes a recompute would) and bounded (a long-lived process cannot grow without limit).
// This file already drives the mask through readLogicalSourceMasked, so its contract is pinned here.
test('lint-mask memo returns identical bytes per option set and never shares entries between views', () => {
  const { maskNonCode, stripComments } = require('../tools/lib/lint-mask');
  const source = '// a trailing comment\nconst re = /a\\/b/g;\nconst s = "a string body";\nconst t = `raw ${s}`;\n';

  const firstMask = maskNonCode(source);
  assert.equal(maskNonCode(source), firstMask, 'a repeated call returns identical bytes');
  assert.equal(stripComments(source), stripComments(source), 'the comment-only view is stable too');
 // The two option sets are separate entries: a string body is hidden in one and visible in the other.
  assert.ok(!maskNonCode(source).includes('a string body'), 'strings are masked by maskNonCode');
  assert.ok(stripComments(source).includes('a string body'), 'the comment-only view keeps string text');
  assert.notEqual(maskNonCode(source), stripComments(source), 'the views are never served for each other');
 // Masking replaces characters in place; it never changes the length or the line count.
  for (const view of [maskNonCode(source), stripComments(source)]) {
    assert.equal(view.length, source.length, 'masking preserves offsets');
    assert.equal(view.split('\n').length, source.split('\n').length, 'masking preserves line count');
  }
});

test('lint-mask memo is bounded by entry count and character budget, and keeps its working set', () => {
  const { maskNonCode } = require('../tools/lib/lint-mask');
  for (let index = 0; index < 6000; index += 1) maskNonCode(`const value${index} = ${index}; // c${index}\n`);
  const stats = maskNonCode.cacheStats();
  assert.ok(stats.entries <= 256, `entries ${stats.entries} must stay within the 256-entry cap`);
  assert.ok(stats.chars <= 8 * 1024 * 1024, `cached chars ${stats.chars} must stay within the 8 MiB budget`);
  const hitsBefore = stats.hits;
 // The most recently inserted sources are still resident, so re-reading them is a pure hit.
  for (let index = 6000 - 32; index < 6000; index += 1) maskNonCode(`const value${index} = ${index}; // c${index}\n`);
  assert.ok(maskNonCode.cacheStats().hits > hitsBefore, 'the most recent sources stay cached');
});

test('entryDigests maps the entry\'s current digest and re-reads after the entry changes', () => {
  const { root, entryText } = makeTempRepo();
  try {
    const first = entryDigests({ root });
    assert.equal(first.size, 1, 'one entry per manifest');
    assert.equal(first.get(sha256(entryText)), ENTRY);

    const rewritten = `${entryText}\n// rewritten by the test (longer, so mtime+size both move)\n`;
    fs.writeFileSync(path.join(root, ENTRY), rewritten);
    const second = entryDigests({ root });
    assert.equal(second.get(sha256(rewritten)), ENTRY, 'the new bytes map to the entry');
    assert.equal(second.get(sha256(entryText)), undefined, 'the old digest is gone');
  } finally { cleanup(root); }
});

test('entryDigests skips a manifest whose entry file is missing from the tree', () => {
  const { root } = makeTempRepo();
  try {
    fs.rmSync(path.join(root, ENTRY));
    assert.equal(entryDigests({ root }).size, 0);
  } finally { cleanup(root); }
});

test('repoRoot() is the directory holding .gitattributes', () => {
  const root = repoRoot();
  assert.equal(root, REPO_ROOT);
  assert.ok(fs.existsSync(path.join(root, '.gitattributes')));
});

// --- The normalized view ---------------------------------------------------------------

test('the four PRE-split spellings each match the normalized view and miss the raw one', () => {
  const { root } = makeTempRepo();
  try {
    const raw = readLogicalSource(ENTRY, { root, normalized: false });
    const normalized = readLogicalSource(ENTRY, { root });
    for (const { rule, pattern, emitted } of PRE_SPLIT_PATTERNS) {
      assert.ok(raw.includes(emitted), `${rule}: the fixture must hold the emitted spelling ${emitted}`);
      assert.ok(new RegExp(pattern, 'm').test(normalized), `${rule}: normalized view must match /${pattern}/`);
      assert.ok(!new RegExp(pattern, 'm').test(raw), `${rule}: raw view must miss /${pattern}/`);
    }
    assert.notEqual(normalized, raw, 'the normalized view is not the raw view');
 // The markers are in both views, and both carry the whole concatenation.
    for (const text of [raw, normalized]) {
      assert.ok(text.includes(`// @@part ${PART}\n`) && text.includes(`// @@part ${INIT}\n`));
    }
    assert.ok(normalized.includes("const approval = require('./lib/api/approval-delivery-action');"),
      'rule 3 re-expresses the specifier against the ENTRY directory (app/)');
  } finally { cleanup(root); }
});

test('the generated header, footer, loader and state are absent from the normalized view; a mid-line assignment stays one', () => {
  const { root } = makeTempRepo();
  try {
    const raw = readLogicalSource(ENTRY, { root, normalized: false });
    const normalized = readLogicalSource(ENTRY, { root });
 // Header (state require, alias require, duplicated pure const) and footer (exports) are generated
 // text: in the raw view, gone from the normalized one -- which is why it parses as one program.
    for (const generated of ["const S = require('../state');", "const pmovedFn = require('../parts/01-moved-fn');", 'exports.movedFn = movedFn;']) {
      assert.ok(raw.includes(generated), `raw view keeps ${generated}`);
      assert.ok(!normalized.includes(generated), `normalized view drops ${generated}`);
    }
 // Rule 4 is column-0 only: the same `S.<name> = ` shape mid-line is a plain assignment, and
 // rule 1 leaves exactly `<name> = `.
    assert.ok(normalized.includes('if (INIT_MARKER) retryCount = 1;'),
      'a mid-statement assignment is not re-declared (that would be a syntax error)');
    assert.ok(!normalized.includes('let retryCount = 1;'));
 // Rule 5: the entry seams `S.__module` / `S.__dirname` are `module` / `__dirname` again, and the
 // `{ __dirname: S.__dirname }` shorthand expansion collapses.
    assert.ok(raw.includes('S.__module.exports = { INIT_MARKER, cfg: S.cfg, __dirname: S.__dirname };'));
    assert.ok(normalized.includes('module.exports = { INIT_MARKER, cfg, __dirname };'));
  } finally { cleanup(root); }
});

test('rule 1 covers plan.state.mutable and undoes the shorthand expansion', () => {
  const { root } = makeTempRepo();
  try {
    const normalized = readLogicalSource(ENTRY, { root });
 // `plan.state.mutable` is `let`/`var` state, which tools/split-file/rewrite-ops.js spells with
 // the same `S.` prefix as `plan.state.bound` -- rule 1 must drop both.
    assert.ok(normalized.includes('let retryCount = 0;'), 'a mutable binding is re-declared as `let`');
    assert.ok(!/\bS\.retryCount\b/.test(normalized), 'no state prefix survives on a mutable name');
 // The emitter expands `{ fn }` / `{ x }` to `{ fn: alias.fn }` / `{ x: S.x }`; the view
 // collapses it back so a pin written against the pre-split shorthand still matches.
    assert.ok(normalized.includes('const exported = { movedFn, cfg: cfg.marker, scaleBase };'),
      'a cross-part shorthand and a state shorthand collapse; `cfg: cfg.marker` (a member VALUE) does not');
    assert.ok(!normalized.includes('movedFn: movedFn'), 'and not collapsed twice or left expanded');
    assert.ok(!normalized.includes('{ movedFn, cfg.marker'), 'the shorthand undo stops at a member tail');
  } finally { cleanup(root); }
});

// A post-split edit that renames a state binding (env-one-name: S.MEMDA_<X> -> S.MEMDA_<X>)
// leaves the plan -- the frozen record of the split -- naming the old one. `S` is the split's reserved
// state identifier, so the renamed `S.<name>` is still restored to its bare name; the loader seams
// (`S.__require`, `S.__dirname`) are not state and keep rule 5's handling.
test('a state name renamed after the split is restored like a planned one', () => {
  const { root } = makeTempRepo();
  try {
    for (const rel of [PART, INIT]) {
      const file = path.join(root, rel);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\bS\.retryCount\b/g, 'S.retryTotal'));
    }
    const normalized = readLogicalSource(ENTRY, { root });
    assert.ok(!/\bS\.retryTotal\b/.test(normalized), 'no state prefix survives on a renamed name');
    assert.ok(/(?<![.\w$])retryTotal\b/.test(normalized), 'the renamed binding reads bare');
    assert.ok(!/\bS\.__/.test(normalized), 'module seams are still restored by rule 5, not read as state');
    assert.doesNotThrow(() => acorn.parse(normalized, { ecmaVersion: 'latest' }));
  } finally { cleanup(root); }
});

// Guard (real tree): no state reference of the split server.js survives into its logical view. A
// post-split rename (S.MEMDA_<X> -> S.MEMDA_<Y>) once left many `S.MEMDA_*` sites there,
// silently, because state names came only from the frozen plan. Any `S.<name>` left in the CODE of the
// view (comments and strings masked) is a state name the normalisation failed to restore.
test('guard: the logical packages/ctm/server.js carries no unrestored S.<name> state reference', () => {
  if (!manifestFor('packages/ctm/server.js')) return; // an unsplit tree has nothing to guard
  const masked = readLogicalSourceMasked('packages/ctm/server.js');
  const leftovers = [...new Set((masked.match(/(?<![.\w$])S\.[A-Za-z_$][\w$]*/g) || []))].sort();
  assert.deepEqual(leftovers, [], `unrestored state references in the logical server.js: ${leftovers.join(', ')}`);
});

// A manifest whose plan is missing is a HALF-WRITTEN SPLIT COMMIT, not a
// pre-split tree. A split commit stages lint/split-manifests/<slug>.json and lint/split-plans/<planSlug>.json
// together (their slugs differ for an html entry), so the pairing is checked, not inferred. The
// normalized view is loud; the raw view still needs no plan.
test('a manifest without its plan throws, naming the plan path; the raw view still reads', () => {
  const { root } = makeTempRepo({ withPlan: false });
  try {
    const expected = `logical-source: ${ENTRY} has a split manifest but no plan at `
      + `${planPathFor(ENTRY)}; a split commit carries both`;
    assert.equal(planPathFor(ENTRY), 'lint/split-plans/app-entry.json');
    assert.throws(() => readLogicalSource(ENTRY, { root }), new Error(expected));
    assert.throws(() => readLogicalSourceMasked(ENTRY, { root }), /has a split manifest but no plan at lint\/split-plans\/app-entry\.json; a split commit carries both/);
 // ... and it is not a one-shot: every normalized read of the broken tree throws.
    assert.throws(() => readLogicalSource(ENTRY, { root }), new Error(expected));

    const raw = readLogicalSource(ENTRY, { root, normalized: false });
    assert.ok(raw.startsWith(`// @@part ${ENTRY}\n`), 'the raw view needs no plan');
    assert.equal(readLogicalSourceMasked(ENTRY, { root, normalized: false }).length, raw.length);
  } finally { cleanup(root); }
});

function writePinsConfig(root, pins) {
  const lintDir = path.join(root, 'lint');
  fs.mkdirSync(lintDir, { recursive: true });
  const configPath = path.join(lintDir, 'source-pins.json');
  fs.writeFileSync(configPath, JSON.stringify({ pins }, null, 2));
  return configPath;
}

function runPinLint(configPath) {
  return spawnSync(process.execPath, [PIN_LINT_BIN, '--config', configPath], { encoding: 'utf8' });
}

test('the four PRE-split spellings pass the pin lint on the normalized view', () => {
  const { root } = makeTempRepo();
  try {
 // `<fixture>/lint/source-pins.json`, run against the fixture repo the helper built (project
 // root = the fixture repo, so `<logical:app/entry.js>` resolves there).
    const configPath = writePinsConfig(root, PRE_SPLIT_PATTERNS.map(({ rule, pattern }) => ({
      id: `pre-split-${rule.split(' ')[0]}`,
      target: `<logical:${ENTRY}>`,
      raw: true,
      must: [pattern],
      why: `the pre-split spelling of a ${rule} site must survive the split`,
      from: 'tests/logical-source.test.js',
    })));
    const result = runPinLint(configPath);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ok \(4 pins over 1 targets\)/);
  } finally { cleanup(root); }
});

test('a <logical:…> pin passes when its must text lives in a part file', () => {
  const { root } = makeTempRepo();
  try {
    const configPath = writePinsConfig(root, [
      {
        id: 'logical-raw-pin',
        target: `<logical:${ENTRY}>`,
        raw: true,
        must: ['function movedFn\\(value\\)', `// @@part ${PART}`],
        why: 'the moved declaration must survive the split',
        from: 'tests/logical-source.test.js',
      },
    ]);
    const result = runPinLint(configPath);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ok \(1 pins over 1 targets\)/);
  } finally { cleanup(root); }
});

test('a <logical:…> pin is masked unless raw, and misses on a real regression', () => {
  const { root } = makeTempRepo();
  try {
    const configPath = writePinsConfig(root, [
      { id: 'logical-masked-sees-comment', target: `<logical:${ENTRY}>`, must: [COMMENT_SENTINEL] },
      { id: 'logical-masked-sees-string', target: `<logical:${ENTRY}>`, must: [STRING_SENTINEL] },
    ]);
    const masked = runPinLint(configPath);
    assert.equal(masked.status, 1, 'a sentinel that exists only inside a comment/string must not satisfy a masked pin');
    assert.match(masked.stderr, /FAIL logical-masked-sees-comment/);

    writePinsConfig(root, [{ id: 'logical-must-missing', target: `<logical:${ENTRY}>`, raw: true, must: ['function deletedByRegression\\('] }]);
    const missing = runPinLint(path.join(root, 'lint', 'source-pins.json'));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /FAIL logical-must-missing .*: must \/function deletedByRegression\\\(\/ not found/);
  } finally { cleanup(root); }
});

test('a <logical:…> pin whose manifest is absent is a missing-target (exit 2)', () => {
  const { root } = makeTempRepo({ withManifest: false, withPlan: false });
  try {
    const configPath = writePinsConfig(root, [
      { id: 'logical-pin-missing', target: `<logical:${ENTRY}>`, raw: true, must: ['function movedFn\\('] },
    ]);
    const result = runPinLint(configPath);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /FAIL logical-pin-missing <logical:app\/entry\.js>: no split manifest for app\/entry\.js/);
  } finally { cleanup(root); }
});

test('evaluatePins reports the logical missing-target as a missing-target failure', () => {
  const { evaluatePins } = require('../tools/source-pin-lint.js');
  const { root } = makeTempRepo({ withManifest: false, withPlan: false });
  try {
    const { failures } = evaluatePins([{ id: 'p', target: `<logical:${ENTRY}>`, must: ['x'] }], root);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].kind, 'missing-target');
    assert.equal(failures[0].reason, `no split manifest for ${ENTRY}`);
  } finally { cleanup(root); }
});

test('a plain file target is still read exactly once and <dashboard-client> still resolves', () => {
  const { evaluatePins, readTargetText } = require('../tools/source-pin-lint.js');
  const { root } = makeTempRepo();
  try {
    fs.writeFileSync(path.join(root, 'plain.js'), 'function plain() {}\n');
    const reads = [];
    const realReadFileSync = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => { reads.push(String(file)); return realReadFileSync.call(fs, file, ...rest); };
    let failures;
    try {
      ({ failures } = evaluatePins([
        { id: 'a', target: 'plain.js', must: ['function plain'] },
        { id: 'b', target: 'plain.js', must: ['function plain'] },
      ], root));
    } finally { fs.readFileSync = realReadFileSync; }
    assert.deepEqual(failures, []);
    assert.equal(reads.filter((f) => f.endsWith('plain.js')).length, 1, 'one read per distinct file target');
    assert.ok(readTargetText('<dashboard-client>', path.join(REPO_ROOT, 'packages/ctm')).length > 0);
  } finally { cleanup(root); }
});

test('rule 4 restores the keyword when the initializer is wrapped onto the next line', () => {
  const { root } = makeTempRepo();
  try {
    const normalized = readLogicalSource(ENTRY, { root });
    const raw = readLogicalSource(ENTRY, { root, normalized: false });
    assert.match(raw, /\nS\.scaleBase =\n  Number\(process\.env\.SCALE \|\| 2\);/, 'the emitted bytes keep the line break after =');
    assert.match(normalized, /\nconst scaleBase =\n  Number\(process\.env\.SCALE \|\| 2\);\n/, 'the keyword comes back and the wrapped initializer is untouched');
    assert.doesNotMatch(normalized, /S\.scaleBase =\n/);
  } finally { cleanup(root); }
});


test('normalized imports can climb to another directory inside the repository', () => {
  const { root } = makeTempRepo();
  try {
 // PART sits two directories below the entry (app/entry/parts/ vs app/): a climb that stays inside the
 // repository is re-spelled from the entry's directory; one that leaves the repository is left alone.
    fs.appendFileSync(path.join(root, PART), "\nconst core = require('../../shared/db');\nconst external = require('../../../../outside');\n");
    const logical = readLogicalSource(ENTRY, { root });
    assert.ok(logical.includes("require('./shared/db')"), 'an in-repository climb is spelled from the entry directory');
    assert.ok(logical.includes("require('../../../../outside')"), 'an out-of-repository target stays unchanged');
  } finally { cleanup(root); }
});

test('normalized imports leave entry-bound requires, property calls and non-code unchanged', () => {
  const { root } = makeTempRepo();
  const snippets = ["S.__require('../db');", "module.require('../db');", "// require('../db');", 'const text = "require(\'../db\')";'];
  try {
    fs.appendFileSync(path.join(root, PART), '\n' + snippets.join('\n') + '\n');
    const logical = readLogicalSource(ENTRY, { root });
 // Rule 5: the entry-bound seam comes back as the bare keyword with its ENTRY-relative spec
 // untouched (never rebased as if it were part-relative); a method call, a comment and a string
 // are not imports and stay byte for byte.
    assert.ok(logical.includes("require('../db');"), 'entry-bound require keeps its entry-relative spec');
    assert.ok(!logical.includes("S.__require("), 'the seam itself is gone from the normalized view');
    for (const snippet of snippets.slice(1)) assert.ok(logical.includes(snippet), snippet);
  } finally { cleanup(root); }
});

test('normalized imports rebase direct requires following spread while preserving member calls', () => {
  const { root } = makeTempRepo();
  try {
    fs.appendFileSync(path.join(root, PART), "\nconst spread = { ...require('../../task-store') };\n"
      + "const sequence = [...require('../../task-store')];\n"
      + "obj.require('../../task-store');\nobj?.require('../../task-store');\n");
    const logical = readLogicalSource(ENTRY, { root });
    assert.ok(logical.includes("{ ...require('./task-store') }"), 'spread dots are not a property receiver');
    assert.ok(logical.includes("[...require('./task-store')]"));
    assert.ok(logical.includes("obj.require('../../task-store')"));
    assert.ok(logical.includes("obj?.require('../../task-store')"));
  } finally { cleanup(root); }
});
// --- First run: the normalized view is the original program in statement order ------

const acorn = require('../node_modules/acorn');
const stripMarkers = (text) => text.replace(/^\/\/ @@part .*\n/gm, '');

function captureStderr(run) {
  const written = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { written.push(String(chunk)); return typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1]() : true; };
  try { return { result: run(), stderr: written.join('') }; } finally { process.stderr.write = realWrite; }
}

test('the normalized view is the pre-split source, byte for byte once the markers are removed, and parses as one program', () => {
  const { root } = makeTempRepo();
  try {
    const normalized = readLogicalSource(ENTRY, { root });
    assert.equal(stripMarkers(normalized), ORIGINAL);
    assert.doesNotThrow(() => acorn.parse(normalized, { ecmaVersion: 'latest' }));
 // Markers interleave with the statements: init (the prologue and the first statements), the
 // part (movedFn sat between them), init again. Each file is named where its text begins.
    const markers = normalized.split('\n').filter((line) => line.startsWith('// @@part ')).map((line) => line.slice('// @@part '.length));
    assert.deepEqual(markers, [INIT, PART, INIT]);
    assert.ok(normalized.startsWith(`// @@part ${INIT}\n'use strict';\nconst INIT_MARKER = 'init-01';\n`), 'the directive prologue and the removed pure const are back in place');
  } finally { cleanup(root); }
});

test('rule 6 puts a destructuring declaration back, rule 4 restores exactly one keyword per binding', () => {
  const { root } = makeTempRepo();
  try {
    const raw = readLogicalSource(ENTRY, { root, normalized: false });
    const normalized = readLogicalSource(ENTRY, { root });
    assert.ok(raw.includes("{ const __split_t = require('../../lib/api/approval-delivery-action'); S.parseApproval = __split_t.parseApproval; S.scaleApproval = __split_t.scale; }"));
    assert.ok(normalized.includes("const { parseApproval, scale: scaleApproval } = require('./lib/api/approval-delivery-action');"));
    assert.ok(!normalized.includes('__split_t'));
 // `let retryCount = 0;` is declared once; the later column-0 `S.retryCount = 2;` was a reassignment.
    assert.equal((normalized.match(/^let retryCount\b/gm) || []).length, 1);
    assert.ok(normalized.includes('\nretryCount = 2;\n'));
  } finally { cleanup(root); }
});

test('a plan that cannot be reconciled with the emitted files falls back to load order, loudly and once', () => {
  const { root } = makeTempRepo();
  try {
    const planPath = path.join(root, planPathFor(ENTRY));
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    plan.init[0].ranges = [[1, 1]]; // eleven statements, one range
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    const first = captureStderr(() => readLogicalSource(ENTRY, { root }));
    assert.match(first.stderr, /\[logical-source\] app\/entry\.js: source order unavailable \(app\/entry\/init\/01\.js: 8 statements do not fit 1 ranges\); load-order view/);
    const second = captureStderr(() => readLogicalSource(ENTRY, { root }));
    assert.equal(second.stderr, '', 'the note is printed once per process');
    assert.equal(second.result, first.result);
 // Load order: the part before the init file, the rewrites still undone, the program still parseable.
    assert.ok(first.result.startsWith(`// @@part ${PART}\nfunction movedFn(value) {`));
    assert.ok(first.result.includes('const cfg = { marker: INIT_MARKER, scaled: movedFn(2) };'));
    assert.doesNotThrow(() => acorn.parse(first.result, { ecmaVersion: 'latest' }));
  } finally { cleanup(root); }
});

test('a pure const whose declaration no emitted file retains is marked where it stood', () => {
  const { root } = makeTempRepo();
  try {
    const partPath = path.join(root, PART);
    fs.writeFileSync(partPath, fs.readFileSync(partPath, 'utf8').replace("const partLabel = 'SPLIT_SENTINEL_ONLY_IN_STRING';\n", ''));
    const normalized = readLogicalSource(ENTRY, { root });
    assert.ok(normalized.includes('// SPLIT_SENTINEL_ONLY_IN_COMMENT\n// @@pure partLabel: declared here before the split; no emitted file retains the declaration\n'));
    assert.ok(!normalized.includes(STRING_SENTINEL));
  } finally { cleanup(root); }
});

// --- The statement-positions sidecar -------------------------------------------------------
// Editing an emitted file IS the post-split way to change a split entry, so the logical
// view must survive an edit that moves a statement's line count. The sidecar records the pairing of
// an unedited tree; a failed SPAN pairing re-pairs the file by statement key instead of falling back
// to load order.

const SIDECAR = 'lint/split-positions/app-entry.json';

test('a line added inside a moved function pairs by key from the sidecar', () => {
  const sided = makeTempRepo();
  const plain = makeTempRepo();
  try {
    const written = writePositions(ENTRY, { root: sided.root });
    assert.equal(written.path, SIDECAR, 'the sidecar is named after the manifest');
    assert.equal(positionsPathFor(ENTRY, { root: sided.root }), SIDECAR);
    assert.ok(fs.existsSync(path.join(sided.root, written.path)));
    assert.equal(written.data.entry, ENTRY);
    assert.equal(written.data.version, 1);
    assert.ok(Object.prototype.hasOwnProperty.call(written.data.files, PART));
 // One block record per statementBlocks() block, with the KEY of the statement, not its span.
    assert.deepEqual(written.data.files[PART].blocks, [{ key: 'fn:movedFn', lines: 5 }]);
    assert.deepEqual(written.data.files[PART].decisions, [{ kind: 'pair', si: 0, ri: 0 }]);

    const probe = '  const l32Probe = 1;';
    for (const { root } of [sided, plain]) {
      const partPath = path.join(root, PART);
      fs.writeFileSync(partPath, fs.readFileSync(partPath, 'utf8').replace('  return value * 2;', `${probe}\n  return value * 2;`));
    }
    const fallback = captureStderr(() => readLogicalSource(ENTRY, { root: plain.root }));
    assert.match(fallback.stderr,
      /\[logical-source\] app\/entry\.js: source order unavailable \(app\/entry\/parts\/01-moved-fn\.js: 1 statements do not fit 1 ranges\); load-order view/);
    const aligned = captureStderr(() => readLogicalSource(ENTRY, { root: sided.root }));
    assert.equal(aligned.stderr, '', 'the sidecar pairs the edited file: no fallback');
    assert.ok(aligned.result.includes(probe), 'the added line is in the moved function');
    assert.doesNotThrow(() => acorn.parse(aligned.result, { ecmaVersion: 'latest' }));
    const markers = aligned.result.split('\n').filter((line) => line.startsWith('// @@part ')).map((line) => line.slice('// @@part '.length));
    assert.deepEqual(markers, [INIT, PART, INIT], 'the marker order is unchanged');
  } finally { cleanup(sided.root); cleanup(plain.root); }
});

test('a statement inserted beside a known one lands right after it', () => {
  const { root } = makeTempRepo();
  try {
    writePositions(ENTRY, { root });
    const initPath = path.join(root, INIT);
    fs.writeFileSync(initPath, fs.readFileSync(initPath, 'utf8').replace('S.retryCount = 0;\n', 'S.retryCount = 0;\nconst l32Inserted = 7;\n'));
    const run = captureStderr(() => readLogicalSource(ENTRY, { root }));
    assert.equal(run.stderr, '');
    const lines = run.result.split('\n');
    const at = lines.indexOf('let retryCount = 0;');
    assert.ok(at >= 0, 'the anchor statement is in the view');
    assert.equal(lines[at + 1], 'const l32Inserted = 7;', 'the new statement follows the one it was written after');
  } finally { cleanup(root); }
});

test('a deleted statement is omitted and every other statement keeps its order', () => {
  const { root } = makeTempRepo();
  try {
    writePositions(ENTRY, { root });
    const before = readLogicalSource(ENTRY, { root });
    assert.ok(before.includes('\nretryCount = 2;\n'), 'the statement is in the unedited view');
    const initPath = path.join(root, INIT);
    fs.writeFileSync(initPath, fs.readFileSync(initPath, 'utf8').replace('S.retryCount = 2;\n', ''));
    const run = captureStderr(() => readLogicalSource(ENTRY, { root }));
    assert.equal(run.stderr, '');
    assert.equal(run.result, before.replace('\nretryCount = 2;', ''), 'the view is the unedited one minus the deleted statement');
    const markers = run.result.split('\n').filter((line) => line.startsWith('// @@part ')).map((line) => line.slice('// @@part '.length));
    assert.deepEqual(markers, [INIT, PART, INIT]);
  } finally { cleanup(root); }
});

test('a sidecar whose planSha256 is not the plan\'s is ignored', () => {
  const { root } = makeTempRepo();
  try {
    const written = writePositions(ENTRY, { root });
    const sidecarPath = path.join(root, written.path);
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    sidecar.planSha256 = 'b'.repeat(64);
    fs.writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));
    const initPath = path.join(root, INIT);
    fs.writeFileSync(initPath, fs.readFileSync(initPath, 'utf8').replace('S.retryCount = 2;', 'S.retryCount =\n  2;'));
    const run = captureStderr(() => readLogicalSource(ENTRY, { root }));
    assert.match(run.stderr, /\[logical-source\] app\/entry\.js: source order unavailable \(app\/entry\/init\/01\.js: 8 statements do not fit 11 ranges\); load-order view/, 'the stale sidecar pairs nothing');
    assert.ok(run.result.startsWith(`// @@part ${PART}\n`), 'the read falls back to load order');
  } finally { cleanup(root); }
});

test('--write-positions exits 2 with `logical-source:` when a file cannot be paired', () => {
  const { root } = makeTempRepo();
  try {
    const planPath = path.join(root, planPathFor(ENTRY));
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    plan.init[0].ranges = [[1, 1]];
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    const result = spawnSync(process.execPath, [require('../packages/shared/repo-root').binScript('logical-source.js', __dirname), '--write-positions', ENTRY],
      { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /logical-source: app\/entry\/init\/01\.js: 8 statements do not fit 1 ranges/);
    assert.ok(!fs.existsSync(path.join(root, 'lint', 'split-positions')), 'no partial sidecar is written');
  } finally { cleanup(root); }
});

function emitSourceFixture(t, source, configure = () => {}) {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const { emitCjs } = require('../tools/split-file/emit-cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logical-header-'));
  t.after(() => cleanup(root));
  const entry = 'app/main.js';
  const planPath = 'lint/split-plans/app-main.json';
  const model = analyze(source, { entry, kind: 'cjs' });
  const plan = makePlan(model, { entry, layoutDir: 'app/main', cap: 1500, target: 1000, sourceSha256: sha256(source) });
  assert.deepEqual(plan.refusals, []);
  configure(plan);
  const planText = JSON.stringify(plan, null, 2) + '\n';
  const result = emitCjs({ source, model, plan, planPath, planSha256: sha256(planText) });
  for (const [file, text] of [...result.files, [planPath, planText],
    ['lint/split-manifests/app-main.js.json', JSON.stringify(result.manifest, null, 2) + '\n']]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return { ...result, root, entry };
}

test('source positions preserve a duplicated pure template containing blank lines', t => {
  const declaration = 'const TEXT = `first line\n\nsecond word\nconst nested = 1;\n`;';
  const source = ["'use strict';", declaration, 'function readText() { return TEXT; }',
    'module.exports = { readText };', ''].join('\n');
  const fixture = emitSourceFixture(t, source);
  assert.doesNotThrow(() => writePositions(fixture.entry, { root: fixture.root }));
  const logical = readLogicalSource(fixture.entry, { root: fixture.root });
  assert.ok(logical.includes(declaration), 'the complete template is restored once');
  assert.equal(logical.split(declaration).length - 1, 1);
});

test('class rewrite insertions belong to exactly one adjacent statement tile', t => {
  const source = ["'use strict';", 'class Box { value() { return 42; } }',
    'function readBox() { return new Box().value(); }', 'module.exports = { readBox };', ''].join('\n');
  const fixture = emitSourceFixture(t, source);
  const { parseFixtureSource } = require('./fixtures/split-file/roundtrip/run-fixture');
  const part = fixture.manifest.names.readBox;
  const nodes = parseFixtureSource(fixture.files.get(part)).body;
  assert.equal(nodes.filter(node => node.type === 'EmptyStatement').length, 0,
    'the preceding class terminator must not leak into the function part');
  assert.doesNotThrow(() => writePositions(fixture.entry, { root: fixture.root }));
  const logical = readLogicalSource(fixture.entry, { root: fixture.root });
  assert.ok(logical.includes('class Box { value() { return 42; } }'));
});

test('a class prefix stays out of an adjacent preceding function tile', t => {
  const source = ["'use strict';", 'function prior() { return 1; }class Box { value() { return 42; } }',
    'function readBox() { return prior() + new Box().value(); }', 'module.exports = { readBox };', ''].join('\n');
  const fixture = emitSourceFixture(t, source);
  const { parseFixtureSource } = require('./fixtures/split-file/roundtrip/run-fixture');
  const part = fixture.files.get(fixture.manifest.names.prior);
  const declarations = parseFixtureSource(part).body
    .filter(node => node.type === 'FunctionDeclaration').map(node => node.id.name);
  assert.ok(declarations.includes('prior'), 'the preceding declaration remains a function');
  assert.ok(declarations.includes('readBox'), 'the following declaration remains a function');
  assert.doesNotMatch(part, /\bS\.Box\s*=/, 'class-assignment prefixes stay in the class init tile');
});


test('source positions retain comments before a pure declaration at a container end', t => {
  const comment = '// Keep this explanation with the final constant.';
  const source = ["'use strict';", 'const FIRST = 1;', comment, 'const LAST = 256;',
    'function readTotal() { return FIRST + LAST; }', 'module.exports = { readTotal };', ''].join('\n');
  const fixture = emitSourceFixture(t, source, plan => {
    const ranges = plan.init.flatMap(init => init.ranges);
    plan.init = [{ id: '01', ranges: ranges.slice(0, -1) }, { id: '02', ranges: ranges.slice(-1) }];
  });
  assert.doesNotThrow(() => writePositions(fixture.entry, { root: fixture.root }));
  const logical = readLogicalSource(fixture.entry, { root: fixture.root });
  assert.ok(logical.includes(comment));
  assert.equal(logical.split(comment).length - 1, 1);
  assert.ok(logical.indexOf(comment) < logical.indexOf('const LAST = 256;'));
});

test('a recorded trailing pure range preserves an expanded block comment after an edit', t => {
  const originalComment = '// explanation';
  const source = ["'use strict';", 'const FIRST = 1;', originalComment, 'const LAST = 256;',
    'function readTotal() { return FIRST + LAST; }', 'module.exports = { readTotal };', ''].join('\n');
  const fixture = emitSourceFixture(t, source, plan => {
    const ranges = plan.init.flatMap(init => init.ranges);
    plan.init = [{ id: '01', ranges: ranges.slice(0, -1) }, { id: '02', ranges: ranges.slice(-1) }];
  });
  writePositions(fixture.entry, { root: fixture.root });
  const init = path.join(fixture.root, 'app/main/init/01.js');
  const comment = '/* expanded explanation\n * preserve this line too\n */';
  fs.writeFileSync(init, fs.readFileSync(init, 'utf8').replace(originalComment, comment));
  const logical = readLogicalSource(fixture.entry, { root: fixture.root });
  assert.ok(logical.includes(comment), 'every line of the edited comment survives together');
  const { parseFixtureSource } = require('./fixtures/split-file/roundtrip/run-fixture');
  const declarations = parseFixtureSource(logical).body
    .filter(node => node.type === 'VariableDeclaration').flatMap(node => node.declarations);
  assert.equal(declarations.find(node => node.id.name === 'FIRST').init.value, 1);
  assert.equal(declarations.find(node => node.id.name === 'LAST').init.value, 256);
});

for (const variant of [
  { name: 'ordinary block', before: [] },
  { name: 'whole-module block before a known destructure', before: [
    "{ const __split_t = require('../../lib/whole'); S.wholeModule = __split_t; }",
  ] },
  { name: 'unsupported mixed block and multiple whole-module neighbors', before: [
    "{ const __split_t = require('../../lib/mixed'); S.cfg = __split_t.cfg; S.newBinding = __split_t.newBinding; }",
    "{ const __split_t = require('../../lib/first'); S.firstModule = __split_t; }",
    "{ const __split_t = require('../../lib/second'); S.secondModule = __split_t; }",
  ] },
  { name: 'nested initializer with protected delimiters', before: [],
    initializer: "pick({ nested: { value: 1 }, text: '} ; {', pattern: /[{};]/, template: `raw } ; {` })",
  },
]) {
  test(`destructure restoration keeps ${variant.name} bounded`, () => {
    const { root } = makeTempRepo();
    try {
      const original = fs.readFileSync(path.join(root, INIT), 'utf8');
      const block = "{ const __split_t = require('../../lib/api/approval-delivery-action'); S.parseApproval = __split_t.parseApproval; S.scaleApproval = __split_t.scale; }";
      const ordinary = variant.initializer ? block.replace("require('../../lib/api/approval-delivery-action')", variant.initializer) : block;
      const comment = '// neighbors retain their own statement and protected } ; { delimiters';
      fs.writeFileSync(path.join(root, INIT), original.replace(block, [...variant.before, comment, ordinary].join('\n')));
      const beforePlan = fs.readFileSync(path.join(root, planPathFor(ENTRY)));
      const normalized = captureStderr(() => readLogicalSource(ENTRY, { root })).result;
      assert.doesNotThrow(() => acorn.parse(normalized, { ecmaVersion: 'latest' }), 'normalization must not join separate blocks');
      const initializer = variant.initializer || "require('./lib/api/approval-delivery-action')";
      assert.ok(normalized.includes(`const { parseApproval, scale: scaleApproval } = ${initializer};`), 'the ordinary neighboring destructure is still restored');
      assert.ok(normalized.includes(comment), 'neighbor comments and their delimiters stay unchanged');
      for (const opaque of variant.before) {
        const expected = opaque.replace(/S\.(\w+)/g, '$1').replaceAll("require('../../lib/", "require('./lib/");
        assert.ok(normalized.includes(expected), 'unsupported blocks retain their complete original statements');
      }
      assert.equal((normalized.match(/function movedFn\b/g) || []).length, 1, 'the existing moved function remains exactly once');
      assert.deepEqual(fs.readFileSync(path.join(root, planPathFor(ENTRY))), beforePlan, 'reading never refreshes the frozen plan');
    } finally { cleanup(root); }
  });
}

// Focused reader regressions use new temporary emitter fixtures, never the retained refusal worlds.
const readerProgramShape = text => JSON.parse(JSON.stringify(acorn.parse(stripMarkers(text), {
  ecmaVersion: 'latest', allowHashBang: true,
}), (key, value) => ['start', 'end', 'loc', 'raw'].includes(key) ? undefined : value));

test('skipped directive tiles do not lend absent preamble trivia to retained statements', t => {
  for (const preamble of ['#!/usr/bin/env node\n', '// original header\n', '// first\n// second\n']) {
    const source = preamble + ["'use strict';", "const LABEL = 'item';", 'const box = { value: LABEL };',
      'function readValue() { return box.value; }', 'module.exports = { readValue };', ''].join('\n');
    const fixture = emitSourceFixture(t, source);
    assert.doesNotThrow(() => writePositions(fixture.entry, { root: fixture.root }));
    const logical = readLogicalSource(fixture.entry, { root: fixture.root });
    assert.deepEqual(readerProgramShape(logical), readerProgramShape(source), 'the executable program and directive order remain exact');
    assert.equal((stripMarkers(logical).match(/'use strict';/g) || []).length, 1);
    assert.ok(!logical.includes(preamble.trim()), 'no missing original preamble bytes are invented');
  }
});

test('explicit property expression values retain keys while genuine shorthands restore', t => {
  const source = ["'use strict';", 'let active = null;', 'let permissionAuthority = null;',
    'function inspectState() { return [',
    '  { active: active ? active.op : null },',
    '  { permissionAuthority: permissionAuthority ? { kid: permissionAuthority.kid } : null },',
    '  { active: active + 1 }, { active: active && active.op },',
    '  { active: active?.op }, { active: active["op"] }, { active: active() },',
    '  { active: active /* preserved continuation */ ? 1 : 0 },',
    '  { active }, { permissionAuthority }, { __dirname },',
    ']; }', 'module.exports = { inspectState };', ''].join('\n');
  const fixture = emitSourceFixture(t, source);
  assert.doesNotThrow(() => writePositions(fixture.entry, { root: fixture.root }));
  const logical = readLogicalSource(fixture.entry, { root: fixture.root });
  assert.deepEqual(readerProgramShape(logical), readerProgramShape(source));
  assert.ok(logical.includes('active: active ? active.op : null'));
  assert.ok(logical.includes('permissionAuthority: permissionAuthority ?'));
  assert.ok(logical.includes('/* preserved continuation */'));
  assert.ok(logical.includes('{ active }') && logical.includes('{ __dirname }'));
 // Explicit properties must retain both their spelling and AST kind for every restoration seam.
  for (const separator of [':\n    ', ':', ':  ']) {
    const explicitSource = ["'use strict';", 'let active = null;',
      'function other() { return active; }',
      'function inspectExplicit() { return [',
      `  { active${separator}active },`,
      `  { __dirname${separator}__dirname },`,
      `  { other${separator}other },`,
      ']; }', 'module.exports = { inspectExplicit };', ''].join('\n');
    const explicitFixture = emitSourceFixture(t, explicitSource);
    assert.doesNotThrow(() => writePositions(explicitFixture.entry, { root: explicitFixture.root }),
      'explicit property lines are retained during state, part-alias and entry-seam restoration');
    const explicitLogical = readLogicalSource(explicitFixture.entry, { root: explicitFixture.root });
    assert.deepEqual(readerProgramShape(explicitLogical), readerProgramShape(explicitSource),
      'explicit properties remain explicit, including multiline values');
    for (const name of ['active', '__dirname', 'other']) {
      assert.ok(explicitLogical.includes(`${name}${separator}${name}`), 'the exact property separator is preserved');
    }
  }
});

test('a proved leading destructure shares its removed directive line without a wildcard floor', t => {
  const firstLine = "'use strict'; const { value } = require('./other');";
  const source = [firstLine, 'function readValue() { return value; }',
    'module.exports = { readValue };', ''].join('\n');
  const fixture = emitSourceFixture(t, source);
  const plan = planFor(fixture.entry, { root: fixture.root });
  assert.deepEqual(plan.init[0].ranges.slice(0, 2), [[1, 1], [1, 1]], 'the fixture proves the shared line in the frozen plan');
  assert.doesNotThrow(() => writePositions(fixture.entry, { root: fixture.root }));
  const logical = stripMarkers(readLogicalSource(fixture.entry, { root: fixture.root }));
  assert.ok(logical.startsWith(firstLine + '\n'), 'the exact retained code fragment rejoins the directive');
  assert.deepEqual(readerProgramShape(logical), readerProgramShape(source));
});

test('an unwitnessed canonical EOF frame remains refused without padding a trailing pure tail', t => {
  const source = ["'use strict';", 'const TABLE = makeTable();', 'const VERSION = 1;',
    '/* GENERATED:END */', '', 'const ENVELOPE = 1;',
    'function readVersion() { return TABLE.value + VERSION + ENVELOPE; }',
    'module.exports = { readVersion };', ''].join('\n');
  const fixture = emitSourceFixture(t, source, plan => {
    const ranges = plan.init.flatMap(init => init.ranges);
    plan.init = [{ id: '01', ranges: ranges.slice(0, -1) }, { id: '02', ranges: ranges.slice(-1) }];
  });
  const init = fs.readFileSync(path.join(fixture.root, 'app/main/init/01.js'), 'utf8');
  assert.ok(init.endsWith('/* GENERATED:END */\n') && !init.endsWith('\n\n'), 'the real producer has finalized this EOF frame');
  assert.throws(() => writePositions(fixture.entry, { root: fixture.root }), /statements do not fit/);
  assert.ok(!fs.existsSync(path.join(fixture.root, positionsPathFor(fixture.entry))), 'no guessed sidecar is written');
});

test('unproved leading same-line executable statements remain a hard positions refusal', t => {
  const source = ["'use strict'; initialize();", 'module.exports = {};', ''].join('\n');
  const fixture = emitSourceFixture(t, source);
  assert.throws(() => writePositions(fixture.entry, { root: fixture.root }), /statements do not fit/);
  assert.ok(!fs.existsSync(path.join(fixture.root, positionsPathFor(fixture.entry))));
});

test('normalized imports rebase direct requires following spread while preserving member calls', () => {
  const { root } = makeTempRepo();
  try {
    fs.appendFileSync(path.join(root, PART), "\nconst spread = { ...require('../../task-store') };\n"
      + "const sequence = [...require('../../task-store')];\n"
      + "obj.require('../../task-store');\nobj?.require('../../task-store');\n");
    const logical = readLogicalSource(ENTRY, { root });
    assert.ok(logical.includes("{ ...require('./task-store') }"), 'spread dots are not a property receiver');
    assert.ok(logical.includes("[...require('./task-store')]"));
    assert.ok(logical.includes("obj.require('../../task-store')"));
    assert.ok(logical.includes("obj?.require('../../task-store')"));
  } finally { cleanup(root); }
});
