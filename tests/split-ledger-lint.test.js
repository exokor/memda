'use strict';

// tools/split-ledger-lint.js: the GATE half of the split move rule.
// A split's ledgers -- lint/split-manifests/<slug>.json and lint/split-plans/<slug>.json -- name the
// entry they describe, so a commit that moves the entry (and its split dir) without them leaves a
// manifest pointing at a path nothing holds. A commit once did exactly that to
// packages/ctm/tests/usage-ledger-read.test.js and main went red (tests/split-file-emit.test.js
// "2 problem(s)"). The hook cannot see a commit that skipped the hook, so the same rule is a
// lint in the gate's always-run chain.
//
// Fixture trees live under os.tmpdir(). The two real-repo cases read this worktree: the current
// tree must be consistent, and the broken commit (main before the repair) must fail.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const { planPathFor, MANIFEST_DIR } = require('../tools/check-isolated-commit');
const { splitLedgerProblems } = require('../tools/split-ledger-lint');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { projectDirs } = require('../tools/lib-repo-layout');
const { binScript } = require('../packages/shared/repo-root.js');

const REPO = path.resolve(__dirname, '..');
const CTM_DIR = projectDirs(REPO).ctm;
const LINT = binScript('split-ledger-lint.js', __dirname);
// The C8 maintained-source canonicality proof is `proveBrowserSourceCanonical`, owned by the export
// transformer. That machinery is export-only -- the exported tree ships none of it -- so
// `browserSourceProblems()` there is a deliberate no-op and the REFUSAL case below cannot be
// exercised. It skips loudly, naming the file.
const OSS_SYNC_SCRIPT = binScript('export.js', REPO, { root: REPO });
const BROKEN_COMMIT = '0123abc456';

const PROJECT = 'pkg';
const NAME = 'thing.test.js';
const ENTRY = `${PROJECT}/tests/${NAME}`;
const SPLIT_DIR = ENTRY.replace(/\.[^.]*$/, '');
const PLAN = planPathFor(ENTRY);
const MANIFEST = `${MANIFEST_DIR}/${path.posix.basename(PLAN).replace(/\.json$/, '')}.json`;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function planText(entry) {
  return `${JSON.stringify({ version: 1, entry, cap: 1500, layout: { dir: entry.replace(/\.[^.]*$/, '') } }, null, 2)}\n`;
}

function manifestText(entry, planSha256) {
  return `${JSON.stringify({
    version: 1,
    entry,
    kind: 'node-test-shared',
    planSha256,
    state: `${SPLIT_DIR}/state.js`,
    files: [entry, `${SPLIT_DIR}/state.js`, `${SPLIT_DIR}/parts/01-thing.js`],
  }, null, 2)}\n`;
}

// A consistent fixture tree: manifest, plan, entry, state and part all present.
function makeFixture(t, overrides = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-ledger-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plan = overrides.plan === undefined ? planText(ENTRY) : overrides.plan;
  const manifest = overrides.manifest === undefined
    ? manifestText(ENTRY, sha256(plan))
    : overrides.manifest;
  const write = (rel, text) => {
    const absolute = path.join(root, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  };
  write(MANIFEST, manifest);
  write(PLAN, plan);
 // A path the manifest itself lists in `deleted[]` is one the split removed (the node-test
 // flavour): the fixture writes neither it nor the file.
  const removed = new Set(JSON.parse(manifest).deleted || []);
  for (const rel of [ENTRY, `${SPLIT_DIR}/state.js`, `${SPLIT_DIR}/parts/01-thing.js`]) {
    if ((overrides.missing || []).includes(rel) || removed.has(rel)) continue;
    write(rel, "module.exports = 1;\n");
  }
  if (overrides.extra) for (const [rel, text] of overrides.extra) write(rel, text);
  return root;
}

function runLint(root) {
  return spawnSync(process.execPath, [LINT, '--root', root], { cwd: REPO, encoding: 'utf8' });
}

test('split-ledger-lint: a consistent tree exits 0 with the one-line summary', (t) => {
  const root = makeFixture(t);
  assert.deepEqual(splitLedgerProblems(root), []);
  const result = runLint(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^split-ledger-lint: 1 manifest\(s\), 4 file\(s\) OK$/m);
});

test('split-ledger-lint: a node-test fragment split deletes its entry on purpose (deleted[])', (t) => {
  const fragment = `${PROJECT}/tests/thing.01.test.js`;
  const manifest = `${JSON.stringify({
    version: 1,
    entry: ENTRY,
    kind: 'node-test',
    planSha256: sha256(planText(ENTRY)),
    files: [fragment],
    fragments: [fragment],
    splices: [],
    deleted: [ENTRY],
  }, null, 2)}\n`;
  const root = makeFixture(t, { manifest, missing: [ENTRY, `${SPLIT_DIR}/state.js`, `${SPLIT_DIR}/parts/01-thing.js`], extra: [[fragment, 'test();\n']] });
  const result = runLint(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^split-ledger-lint: 1 manifest\(s\), 2 file\(s\) OK$/m);
});

test('split-ledger-lint: a missing entry is a problem (with no tier sibling to point at)', (t) => {
  const root = makeFixture(t, { missing: [ENTRY] });
  const result = runLint(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, new RegExp(`${ENTRY.replace(/[.]/g, '\\.')}`));
  assert.match(result.stdout + result.stderr, new RegExp(MANIFEST.replace(/[.]/g, '\\.')));
});

test('split-ledger-lint: a files[] path missing under a sibling tier names the file it probably moved to', (t) => {
  const declared = `${SPLIT_DIR}/parts/01-thing.js`;
  const moved = declared.replace('/tests/', '/tests-integration/');
  const root = makeFixture(t, { missing: [declared], extra: [[moved, 'module.exports = 1;\n']] });
  const result = runLint(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const output = result.stdout + result.stderr;
  assert.match(output, new RegExp(`${declared.replace(/[.]/g, '\\.')} \\(moved to ${moved.replace(/[.]/g, '\\.')}\\? move the manifest and plan with it\\)`));
});

test('split-ledger-lint: a plan whose sha256 is not the manifest planSha256 is a problem', (t) => {
  const root = makeFixture(t, { manifest: manifestText(ENTRY, 'f'.repeat(64)) });
  const result = runLint(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /planSha256/);
});

test('split-ledger-lint: a plan naming another entry is a problem', (t) => {
  const other = `${PROJECT}/tests-integration/${NAME}`;
  const plan = planText(other);
  const root = makeFixture(t, { plan, manifest: manifestText(ENTRY, sha256(plan)) });
  const result = runLint(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /names entry/);
});

test('split-ledger-lint: a plan that is not JSON is a problem', (t) => {
  const root = makeFixture(t, { manifest: manifestText(ENTRY, sha256(planText(ENTRY))) });
  fs.writeFileSync(path.join(root, PLAN), 'not json\n');
  const result = runLint(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /not JSON/);
});

test('split-ledger-lint: this worktree is consistent', () => {
  const result = spawnSync(process.execPath, [LINT, '--root', '.'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^split-ledger-lint: \d+ manifest\(s\), \d+ file\(s\) OK$/m);
});

test(`split-ledger-lint: the split ${BROKEN_COMMIT} left behind is reported`, (t) => {
  const probe = spawnSync('git', ['cat-file', '-e', `${BROKEN_COMMIT}^{commit}`], { cwd: REPO, encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip(`${BROKEN_COMMIT} is not in this clone`);
    return;
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-ledger-broken-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tarPath = path.join(root, 'tree.tar');
 // The ledgers and the two tiers only: nothing else is needed to see the manifest name a path the
 // moved files no longer hold (the full tree is ~330 MiB).
  execFileSync('git', [
    'archive', '--format=tar', '-o', tarPath, BROKEN_COMMIT,
    'lint/split-manifests', 'lint/split-plans', `${CTM_DIR}/tests`, `${CTM_DIR}/tests-integration`,
  ], { cwd: REPO, env: sanitizedGitEnv(), encoding: 'utf8' });
  execFileSync('tar', ['-xf', tarPath, '-C', root], { cwd: REPO, encoding: 'utf8' });
  const entry = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_DIR, `${CTM_DIR}-tests-usage-ledger-read.test.js.json`), 'utf8')).entry;
  const result = runLint(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok((result.stdout + result.stderr).includes(entry), `the report names ${entry}`);
  assert.match(result.stdout + result.stderr, /moved to .*move the manifest and plan with it/);
});

// Canonical v2 browser splits emit an entry manifest AND an owner-linked logical data record
// (<slug>.logical.json) in the same directory. The record is not an entry manifest: it is accepted
// only through the owner's canonical catalog proof and logical read, and every lookalike refuses.
const BROWSER_ENTRY = 'public/js/owner.js';
const BROWSER_SOURCE = '(function () { function value() { return 7; } window.Owner = value; })();\n';
const BROWSER_HTML = '<script src="js/owner.js"></script>';

// The tree the canonical pure v2 analyze/plan/emit APIs produce; `mutate(root, emitted)` tampers.
function browserFixture(t, mutate) {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan } = require('../tools/split-file/plan');
  const { emitBrowserBatch } = require('../tools/split-file/browser-delivery');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-ledger-browser-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = analyze(BROWSER_SOURCE, { entry: BROWSER_ENTRY, kind: 'browser-iife' });
  const planned = plan(model, { entry: BROWSER_ENTRY, sourceSha256: sha256(BROWSER_SOURCE) });
  const batch = emitBrowserBatch({ families: [{ source: BROWSER_SOURCE, model, plan: planned }],
    companions: new Map([['public/index.html', { text: BROWSER_HTML, sha256: sha256(BROWSER_HTML), mode: 0o644 }]]) });
  for (const [file, text] of [...batch.files, [planPathFor(BROWSER_ENTRY), JSON.stringify(planned)]]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const manifest = batch.manifests.get(BROWSER_ENTRY);
  const emitted = {
    manifest, manifestRel: manifest.logical.recordPath.replace(/\.logical\.json$/, '.json'),
    recordRel: manifest.logical.recordPath, planRel: planPathFor(BROWSER_ENTRY),
    readJson: (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')),
    writeJson: (rel, value) => fs.writeFileSync(path.join(root, rel), `${JSON.stringify(value, null, 2)}\n`),
  };
  if (mutate) mutate(root, emitted);
  return { root, emitted };
}

test('split-ledger-lint: a canonical v2 browser split counts its entry manifest and validates its logical record', (t) => {
  const { root, emitted } = browserFixture(t);
  assert.ok(emitted.recordRel.endsWith('.logical.json'), 'the canonical producer emits the record beside the manifest');
  assert.ok(fs.existsSync(path.join(root, emitted.manifestRel)), emitted.manifestRel);
  assert.deepEqual(splitLedgerProblems(root), []);
  const result = runLint(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^split-ledger-lint: 1 owner-linked metadata record\(s\) validated$/m);
  assert.match(result.stdout, new RegExp(`^split-ledger-lint: 1 manifest\\(s\\), ${emitted.manifest.files.length + 1} file\\(s\\) OK$`, 'm'));
  assert.doesNotMatch(result.stdout + result.stderr, /names no entry/);
});

test('split-ledger-lint: a canonical record beside a legacy split keeps every legacy check', (t) => {
  const { root } = browserFixture(t, (dir) => {
    const plan = planText(ENTRY);
    for (const [rel, text] of [[PLAN, plan], [MANIFEST, manifestText(ENTRY, 'f'.repeat(64))],
      [ENTRY, 'module.exports = 1;\n'], [`${SPLIT_DIR}/state.js`, 'module.exports = 1;\n']]) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
  });
  const problems = splitLedgerProblems(root).join('\n');
  assert.match(problems, new RegExp(`declared file is missing: ${SPLIT_DIR.replace(/[.]/g, '\\.')}/parts/01-thing\\.js`));
  assert.match(problems, /does not match planSha256/);
  assert.doesNotMatch(problems, /logical\.json/, 'the valid record is not collateral damage');
});

// Each control: the tamper, and the catalog/canonical reason that must appear. The record row is never
// silently ignored -- every case also exits non-zero.
const RECORD_CONTROLS = [
  ['an unknown lookalike *.logical.json', (dir) => fs.writeFileSync(path.join(dir, MANIFEST_DIR, 'public-js-ghost.js.logical.json'),
    `${JSON.stringify({ version: 1, owner: 'public/js/ghost.js' })}\n`), /public-js-ghost\.js\.logical\.json: names no entry[\s\S]*unclaimed or invalid metadata record: lint\/split-manifests\/public-js-ghost\.js\.logical\.json/],
  ['an orphan record (owner manifest deleted)', (dir, e) => fs.unlinkSync(path.join(dir, e.manifestRel)), /unclaimed or invalid metadata record: .*\.logical\.json/],
  ['a record naming the wrong owner', (dir, e) => e.writeJson(e.recordRel, { ...e.readJson(e.recordRel), owner: 'public/js/other.js' }), /missing\/invalid browser record/],
  ['a record with the wrong plan digest', (dir, e) => e.writeJson(e.recordRel, { ...e.readJson(e.recordRel), planSha256: 'f'.repeat(64) }), /missing\/invalid browser record/],
  ['a record with the wrong source digest', (dir, e) => e.writeJson(e.recordRel, { ...e.readJson(e.recordRel), sourceSha256: 'e'.repeat(64) }), /missing\/invalid browser record/],
  ['an owner whose record link points elsewhere', (dir, e) => e.writeJson(e.manifestRel, { ...e.manifest,
    logical: { ...e.manifest.logical, recordPath: `${MANIFEST_DIR}/elsewhere.logical.json` } }), /invalid record ownership/],
  ['an owner whose plan bytes changed', (dir, e) => fs.appendFileSync(path.join(dir, e.planRel), '\n'), /stale plan binding[\s\S]*does not match planSha256|does not match planSha256[\s\S]*stale plan binding/],
  ['an owner whose plan is missing', (dir, e) => fs.unlinkSync(path.join(dir, e.planRel)), /plan is missing[\s\S]*missing metadata input/],
  ['a missing record', (dir, e) => fs.unlinkSync(path.join(dir, e.recordRel)), /missing\/invalid browser record/],
  ['a duplicate owner claiming the same record', (dir, e) => e.writeJson(`${MANIFEST_DIR}/copy-of-owner.json`, e.manifest),
    /duplicate browser owner[\s\S]*\.logical\.json: names no entry|\.logical\.json: names no entry[\s\S]*duplicate browser owner/],
  ['a malformed record', (dir, e) => fs.writeFileSync(path.join(dir, e.recordRel), 'not json\n'), /\.logical\.json: not JSON/],
  ['a record containing invalid raw UTF-8', (dir, e) => fs.writeFileSync(path.join(dir, e.recordRel), Buffer.from([0xff])), /unreadable/],
  ['a plan reached through a symlink', (dir, e) => {
    const target = path.join(dir, 'original-plan.json');
    fs.renameSync(path.join(dir, e.planRel), target);
    fs.symlinkSync(target, path.join(dir, e.planRel));
  }, /plan is missing[\s\S]*missing metadata input/],
  ['a record whose statement envelope was tampered', (dir, e) => {
    const record = e.readJson(e.recordRel);
    e.writeJson(e.recordRel, { ...record, statements: [...record.statements, record.statements[0]] });
  }, /canonical logical read refused/],
];

for (const [label, mutate, reason] of RECORD_CONTROLS) {
  test(`split-ledger-lint: ${label} refuses`, (t) => {
    const { root } = browserFixture(t, mutate);
    const problems = splitLedgerProblems(root);
    assert.ok(problems.length > 0, `${label} must not pass`);
    assert.match(problems.join('\n'), reason);
  });
}

// ── C8: the maintained-source canonicality proof ────────────────────────────────────
// A change once edited owned members of the recorded message-renderer family without re-recording
// it, passed pre-commit, and left main red post-merge on
// `browser-v2 export proof: noncanonical source plan ...` (the export browser-split proof,
// proveSourceBatch). The lint now runs that very source-side proof over the tree. The proof
// authenticates exactly a two-owner cohort -- `memda.js` the browser-identity entry, `message-renderer.js`
// the commonjs-loader entry, each with its shared companion pages -- because a lone family is not a
// cohort the export owns and the proof deliberately gives no verdict on one. These fixtures therefore
// build that two-owner cohort from the splitter's OWN canonical construction (the same shape
// tests/check-isolated-split-record.test.js and tests/split-file-browser-record.test.js use) instead of
// copying this worktree's ~200 KiB recorded cohort: the rule under test is a maintained edit to an owned
// member, not this repository's own bytes, and the real-tree case below still proves the recorded cohort
// of THIS worktree canonical. (Re-planning the real cohort in every case ran ~11 s apiece and pushed the
// file past its unit-tier budget.)
const COHORT = [`${CTM_DIR}/public/js/memda.js`, `${CTM_DIR}/public/js/message-renderer.js`];
const RENDERER = COHORT[1];
const RENDERER_PART = `${CTM_DIR}/public/js/message-renderer/parts/01-functions.js`;
const DESKTOP = `${CTM_DIR}/public/index.html`;
const MOBILE = `${CTM_DIR}/public/m/index.html`;
const SHELL = `${CTM_DIR}/public/m/sw.js`;
const line = (...parts) => `${parts.join('\n')}\n`;

// A canonical two-owner cohort, written by the splitter's own canonical construction: exactly the tree
// the export proof authenticates as already canonical. `mutate(root)` then tampers the copy the way a
// maintained edit would (fixtures live under os.tmpdir()).
function cohortFixture(t, mutate) {
  const { analyze } = require('../tools/split-file/analyze');
  const { plan } = require('../tools/split-file/plan');
  const { sortValue } = require('../tools/split-file');
  const { bindPlanCompanions } = require('../tools/split-file/browser-delivery');
  const canonical = require('../tools/split-file/browser-canonical');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-ledger-cohort-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = new Map([
    [COHORT[0], line('window.Memda = (function () {', "  'use strict';", "  const label = 'Memda';",
      '  function title() { return label; }', '  function subtitle() { return `${label}!`; }',
      '  return { title, subtitle };', '})();')],
    [COHORT[1], line('(function () {', "  'use strict';",
      "  const contract = typeof module !== 'undefined' ? require('./memda-message-contract') : globalThis.MemdaMessageContract;",
      '  function identity(value) { return value; }',
      '  function renderMessage(value) {', '    let out = value;',
      ...Array.from({ length: 40 }, () => "    out += '';"),
      '    return identity(out);', '  }',
      '  const api = { renderMessage, contract };',
      "  if (typeof module !== 'undefined' && module.exports) module.exports = api;",
      "  if (typeof window !== 'undefined') window.MessageRenderer = api;", '})();')],
  ]);
  const companions = new Map([
    [DESKTOP, line('<!doctype html><!-- outside the owner groups -->', '<script src="/js/earlier.js"></script>',
      '  <script src="/js/memda.js?v=desktop-MEMDA"></script>', '<!-- between owners -->',
      "  <script src='js/message-renderer.js?v=desktop-MEMDA'></script>", '<footer>untouched</footer>')],
    [MOBILE, line('<!-- mobile shell -->', '    <script src="../js/message-renderer.js?v=mobile-MEMDA"></script>', '<aside>tail</aside>')],
    [SHELL, line("const CACHE_NAME = 'Memda-v1';", "const SHELL_ASSETS = ['../js/earlier.js', '../js/message-renderer.js?v=mobile-MEMDA', '/keep.svg'];",
      "self.addEventListener('install', event => event.waitUntil(caches.open(CACHE_NAME)));")],
  ].map(([file, text]) => [file, { text, sha256: sha256(text), mode: file === MOBILE ? 0o755 : 0o644 }]));
  const families = COHORT.map((entry, index) => {
    const source = sources.get(entry);
    const model = analyze(source, { entry, kind: 'browser-iife' });
    assert.deepEqual(model.refusals, [], `${entry} analyzes without refusals`);
    const planned = plan(model, { entry, target: 1000, cap: 1200, sourceSha256: sha256(source), sourceMode: index ? 0o755 : 0o644 });
    planned.container = { file: DESKTOP, src: path.posix.basename(entry) };
    bindPlanCompanions(planned, companions);
    const planBytes = `${JSON.stringify(sortValue(planned), null, 2)}\n`;
    return { source, model, plan: JSON.parse(planBytes), planSha256: sha256(planBytes), planBytes, planPath: planPathFor(entry) };
  });
  const emitted = canonical.emitWithPlans(families, companions);
  for (const [file, text] of emitted.files) {
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
    fs.chmodSync(absolute, (emitted.modes.get(file) ?? 0o644) === 0o755 ? 0o755 : 0o644);
  }
 // The two non-member sources the cohort's entries import, so the tree is complete.
  for (const [rel, text] of [
    [`${CTM_DIR}/public/js/earlier.js`, 'function unrelated() { return 7; }\n'],
    [`${CTM_DIR}/public/js/memda-message-contract.js`, "module.exports = { label: 'Memda' };\n"],
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  if (mutate) mutate(root);
  return root;
}

function rewritePart(root, transform) {
  const absolute = path.join(root, RENDERER_PART);
  const before = fs.readFileSync(absolute, 'utf8');
  const after = transform(before);
  assert.notEqual(after, before, `${RENDERER_PART} was rewritten`);
  fs.writeFileSync(absolute, after);
}

test('split-ledger-lint: the recorded v2 browser cohort is canonical, so the proof passes it', (t) => {
  const root = cohortFixture(t);
  const result = runLint(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^split-ledger-lint: 2 manifest\(s\), \d+ file\(s\) OK$/m);
});

test('split-ledger-lint: a maintained edit that moves the statement partition without a re-record is refused', (t) => {
  if (!fs.existsSync(OSS_SYNC_SCRIPT)) {
    t.skip(`no ${path.relative(REPO, OSS_SYNC_SCRIPT)} in this tree: the canonicality proof is source-tree-only`);
    return;
  }
  const root = cohortFixture(t, (dir) => rewritePart(dir, (text) => {
    const footer = text.lastIndexOf('C.parts.');
    assert.ok(footer > 0, 'the renderer part carries its exports footer');
    return `${text.slice(0, footer)}\n\nfunction maintainedExtra(value) {\n  return value + 1;\n}\n${text.slice(footer)}`;
  }));
  const result = runLint(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const output = result.stdout + result.stderr;
  assert.match(output, /noncanonical source plan/);
  assert.ok(output.includes(RENDERER), `the report names ${RENDERER}`);
  assert.match(output, /re-record the split family: node tools\/split-file\.js record --browser/);
});

test('split-ledger-lint: a maintained edit inside a function body moves no plan decision and is not refused', (t) => {
  const root = cohortFixture(t, (dir) => rewritePart(dir, (text) => text.replace("    out += '';", "    out += 'x';")));
  const result = runLint(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^split-ledger-lint: 2 manifest\(s\), \d+ file\(s\) OK$/m);
});
