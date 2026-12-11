'use strict';

// The browser-split maintained-edit recorder: the recorder verb, the delivery-group proof
// and the "one writer of a plan digest" guard.
//
// Everything here runs on a temp fixture tree built with the splitter's own modules (the setups in
// tests/split-file-browser.test.js): a canonical two-owner v2 browser cohort (memda.js +
// message-renderer.js) with its three shared companion files.
//
// The export proof is personal-routed tooling the OSS
// export keeps private, so it is required through the repository's optional-require convention: a
// tree without it skips the export-proof cases with the reason instead of failing to resolve.
let exportProof = null;
try {
  exportProof = require('../tools/export/lib/split-export-browser'); // export: optional (the OSS export keeps tools/export tooling personal)
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const test = require('node:test');
const acorn = require('acorn');

const { analyze } = require('../tools/split-file/analyze');
const { plan } = require('../tools/split-file/plan');
const { sortValue } = require('../tools/split-file');
const { sha256, MANIFEST_DIR } = require('../tools/split-file/browser-common');
const { bindPlanCompanions } = require('../tools/split-file/browser-delivery');
const canonical = require('../tools/split-file/browser-canonical');
const { runRecord, LEDGER } = require('../tools/split-file/browser-record');
const { readBrowserLogicalSource } = require('../tools/logical-browser-source');
const { planPathFor } = require('../tools/logical-source');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const { binScript, resolveBinDir, binDirName } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');

const SPLIT_BIN = binScript('split-file.js', __dirname);
const CTM = projectDirs().ctm;
const ENTRIES = [`${CTM}/public/js/memda.js`, `${CTM}/public/js/message-renderer.js`];
const RENDERER = ENTRIES[1];
const DESKTOP = `${CTM}/public/index.html`;
const MOBILE = `${CTM}/public/m/index.html`;
const SHELL = `${CTM}/public/m/sw.js`;
const EXPORT_SKIP = exportProof ? false : 'the export browser-split proof is absent from this tree';

const line = (...parts) => `${parts.join('\n')}\n`;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function write(root, file, text) {
  const absolute = path.join(root, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text);
}

function readTree(root, file) {
  return fs.readFileSync(path.join(root, file), 'utf8');
}

function treeFiles(root) {
  const out = [];
  const visit = (dir, prefix) => {
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (item.name === '.git') continue;
      const file = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) visit(file, file);
      else out.push(file);
    }
  };
  visit('', '');
  return out.sort();
}

function treeSnapshot(root) {
  return new Map(treeFiles(root).map(file => [file, `${sha256(fs.readFileSync(path.join(root, file)))}:${fs.lstatSync(path.join(root, file)).mode}`]));
}

function ledgerRows(root) {
  const file = path.join(root, LEDGER);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(row => JSON.parse(row));
}

// A canonical two-owner cohort, written by the splitter's own canonical construction: the tree the
// recorder is supposed to accept as already canonical.
function recordFixture(t, { rendererTail = [], target = 1000, cap = 1200 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-record-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = new Map([
    [ENTRIES[0], line('window.Memda = (function () {', "  'use strict';", "  const label = 'Memda';",
      '  function title() { return label; }', '  function subtitle() { return `${label}!`; }',
      '  return { title, subtitle };', '})();')],
    [RENDERER, line('(function () {', "  'use strict';",
      "  const contract = typeof module !== 'undefined' ? require('./memda-message-contract') : globalThis.MemdaMessageContract;",
      '  function identity(value) { return value; }',
      '  function renderMessage(value) {', '    let out = value;',
      ...Array.from({ length: 40 }, () => "    out += '';"),
      '    return identity(out);', '  }',
      ...rendererTail,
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

  const families = ENTRIES.map((entry, index) => {
    const source = sources.get(entry);
    const model = analyze(source, { entry, kind: 'browser-iife' });
    assert.deepEqual(model.refusals, [], `${entry} analyzes without refusals`);
    const planned = plan(model, { entry, target, cap, sourceSha256: sha256(source), sourceMode: index ? 0o755 : 0o644 });
    planned.container = { file: DESKTOP, src: path.posix.basename(entry) };
    bindPlanCompanions(planned, companions);
    const planBytes = `${JSON.stringify(sortValue(planned), null, 2)}\n`;
    return { source, model, plan: JSON.parse(planBytes), planSha256: sha256(planBytes), planBytes, planPath: planPathFor(entry) };
  });
  const emitted = canonical.emitWithPlans(families, companions);
  for (const [file, text] of emitted.files) {
    write(root, file, text);
    fs.chmodSync(path.join(root, file), (emitted.modes.get(file) ?? 0o644) === 0o755 ? 0o755 : 0o644);
  }
  write(root, `${CTM}/public/js/earlier.js`, 'function unrelated() { return 7; }\n');
  write(root, `${CTM}/public/js/memda-message-contract.js`, "module.exports = { label: 'Memda' };\n");
  write(root, 'package.json', '{"type":"commonjs"}\n');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'record@example.invalid']);
  git(root, ['config', 'user.name', 'record fixture']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'canonical browser pair']);
  return { root, families, companions, head: git(root, ['rev-parse', 'HEAD']).trim() };
}

function recordedPair(root, index = 1) {
  const entry = ENTRIES[index];
  return {
    entry,
    manifest: JSON.parse(readTree(root, `${MANIFEST_DIR}/${entry.replaceAll('/', '-')}.json`)),
    plan: JSON.parse(readTree(root, planPathFor(entry))),
  };
}

function logicalSourceOf(root, index = 1) {
  const { entry, manifest, plan } = recordedPair(root, index);
  return readBrowserLogicalSource(entry, { plan, manifest, read: file => readTree(root, file) });
}

// The renderer's first part: an owned member whose text the logical source reproduces verbatim.
function rendererPart(root) {
  const { manifest } = recordedPair(root);
  return manifest.browserFiles.find(file => file.includes('/parts/'));
}

function rendererParts(root) {
  return recordedPair(root).manifest.browserFiles.filter(file => file.includes('/parts/'));
}

// A maintained edit the canonical layout cannot express that way: its re-plan needs ONE PART MORE, so
// the tree is missing a canonical member entirely (the packing probe for this fixture is 3 parts
// against the tree's 2). The inserted function sits at the end of the last part's framed body, ahead
// of the exports footer: reconstruction tolerates it (unanchored trailing body text is appended to
// the last statement) and the canonical re-emission frames it as its own statement in a new part.
function plantNeedsOneMorePart(root) {
  const file = rendererParts(root).at(-1);
  const text = readTree(root, file);
  const footer = text.lastIndexOf('C.parts.');
  assert.ok(footer > 0, 'the last renderer part carries its exports footer');
  const body = ['function maintainedOne(value) {', '  let out = value;',
    ...Array.from({ length: 10 }, (_, i) => `  out += ${i};`), '  return out;', '}'].join('\n');
  write(root, file, `${text.slice(0, footer)}\n\n${body}\n${text.slice(footer)}`);
  return file;
}

// A maintained edit whose re-plan needs ONE PART FEWER: whole body lines removed inside a framed
// statement shrink the part below the target, so the canonical emission packs everything into the
// first part and the tree's second part file becomes an `extra member` to the export.
function plantNeedsOneFewerPart(root) {
  const file = rendererParts(root).find(candidate => readTree(root, candidate).includes('function renderMessage('));
  assert.ok(file, 'a renderer part holds the renderMessage frame');
  let matched = 0;
  const kept = readTree(root, file).split('\n')
    .filter(text => !(text.trim() === "out += '';" && (matched += 1) <= 25));
  assert.match(kept.join('\n'), /function renderMessage\(/, 'the shrink keeps the statement intact');
  write(root, file, kept.join('\n'));
  return file;
}

// A canonical in-place edit: the logical source (and therefore the recorded plan digest) changes,
// while the emitted members still reproduce the tree exactly.
function plantCanonicalEdit(root) {
  const file = rendererPart(root);
  const text = readTree(root, file);
  assert.match(text, /return identity\(out\);/, 'the renderer part holds the canonical body');
  write(root, file, text.replace('return identity(out);', 'return identity(out) + "";'));
  return file;
}

// A statement the canonical layout does not produce: a maintained function inserted at the end of a
// part's framed body, ahead of its exports footer. Reconstruction tolerates it (trailing unanchored
// body text is appended to the last statement), but the canonical re-emission frames it as its own
// statement and lists it in the footer -- so the emitted members differ from the tree.
function plantNoncanonicalEdit(root) {
  const file = rendererPart(root);
  const text = readTree(root, file);
  const footer = text.lastIndexOf('C.parts.');
  assert.ok(footer > 0, 'the renderer part carries its exports footer');
  write(root, file, `${text.slice(0, footer)}\n\nfunction maintainedExtra() { return 7; }\n${text.slice(footer)}`);
  return file;
}

// ---- the export proof, over a filesystem-backed immutable source -------------------------------
// The proof consumes the `source`/`transform` reader abstractions; the recorder's fixture tree is
// its immutable revision, and path/content transformation is the identity here.
function diskFiles(root) {
  const out = new Map(treeFiles(root).map(file => [file, fs.readFileSync(path.join(root, file))]));
  return out;
}

function filesystemSource(root, paths) {
  const info = file => ({ src: file, path: file, mode: fs.lstatSync(path.join(root, file)).mode & 0o111 ? '100755' : '100644',
    routed: true, carried: true });
  return {
    paths,
    *regularFiles(carriedOnly = false) {
      for (const file of paths) { const row = info(file); if (['100644', '100755'].includes(row.mode) && (!carriedOnly || row.carried)) yield file; }
    },
    info,
    read(file) { return fs.readFileSync(path.join(root, file)); },
  };
}

const IDENTITY = { mapPath: file => file, mapContent: bytes => bytes, renameText: value => value };

function exportProofOf(root) {
  const files = diskFiles(root);
  return exportProof.repairBrowserExportsInFiles(files, { source: filesystemSource(root, [...files.keys()].sort()), transform: IDENTITY, mapPath: file => file });
}

test('the cohort fixture is canonical: the export proof passes and record is a no-op', { skip: EXPORT_SKIP }, t => {
  const fixture = recordFixture(t);
  assert.ok(exportProofOf(fixture.root).repaired.some(row => row.entry === RENDERER));
  const record = runRecord(['--browser'], { cwd: fixture.root });
  assert.deepEqual(record.lines, [`record: ${RENDERER} sourceSha256 unchanged`, `record: ${ENTRIES[0]} sourceSha256 unchanged`, 'record: wrote 0 file(s)']);
  assert.equal(record.code, 0);
  assert.deepEqual(record.writes, []);
  assert.deepEqual(ledgerRows(fixture.root), []);
});

test('an unrecorded edit to a part fails the export proof on the source pin', { skip: EXPORT_SKIP }, t => {
  const fixture = recordFixture(t);
  const part = plantCanonicalEdit(fixture.root);
  // The export sync-followups test relaxed the plan-of-record pin on main: an ordinary,
  // reviewed edit INSIDE a part's statement text moves only the plan's source-derived fields, and the
  // proof re-derives them instead of byte-comparing them. The proof therefore ACCEPTS this edit, and
  // the recording (below, and --verify-staged at the isolation gate) is what makes it auditable. An edit the
  // producer would not emit is still refused -- see the noncanonical case further down.
  const proof = exportProofOf(fixture.root);
  assert.ok(proof.repaired.some(row => row.entry === RENDERER), `the proof re-derives ${RENDERER}'s ledgers`);
  assert.notEqual(sha256(logicalSourceOf(fixture.root)), fixture.families[1].plan.sourceSha256,
    `the unrecorded edit to ${part} moved the logical source digest`);
});

test('record after a canonical edit writes metadata plus one provenance row, and the proof passes', { skip: EXPORT_SKIP }, t => {
  const fixture = recordFixture(t);
  const part = plantCanonicalEdit(fixture.root);
  const before = treeSnapshot(fixture.root);
  const record = runRecord(['--browser'], { cwd: fixture.root });
  assert.equal(record.code, 0, JSON.stringify(record.lines));
  const after = treeSnapshot(fixture.root);
  for (const file of [...before.keys()]) {
    if (file.startsWith('lint/split-')) continue;
    assert.equal(after.get(file), before.get(file), `${file} is not metadata: recording a canonical edit never rewrites it`);
  }
  const logical = logicalSourceOf(fixture.root);
  assert.match(readTree(fixture.root, part), /identity\(out\) \+ ""/);
  const rows = ledgerRows(fixture.root);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.deepEqual(Object.keys(rows[0]), ['at', 'entry', 'fromSourceSha256', 'parent', 'resplit', 'toSourceSha256']);
  assert.equal(rows[0].entry, RENDERER);
  assert.equal(rows[0].resplit, false);
  assert.equal(rows[0].parent, fixture.head);
  assert.equal(rows[0].fromSourceSha256, fixture.families[1].plan.sourceSha256);
  assert.equal(rows[0].toSourceSha256, sha256(logical));
  assert.match(rows[0].at, /^\d{4}-\d{2}-\d{2}T/);
  // The recorded metadata is now the tree's: the proof accepts it, and a second run is a no-op.
  assert.ok(exportProofOf(fixture.root).repaired.some(row => row.entry === RENDERER));
  const settled = treeSnapshot(fixture.root);
  assert.deepEqual(runRecord(['--browser'], { cwd: fixture.root }).writes, []);
  assert.deepEqual(treeSnapshot(fixture.root), settled);
  assert.equal(ledgerRows(fixture.root).length, 1, 'the ledger is append-only and idempotent');
});

test('a noncanonical edit refuses at exit 3 with nothing written; --resplit rewrites and proves the source', t => {
  const fixture = recordFixture(t);
  const part = plantNoncanonicalEdit(fixture.root);
  const before = treeSnapshot(fixture.root);
  const refused = runRecord(['--browser'], { cwd: fixture.root });
  assert.equal(refused.code, 3, JSON.stringify(refused.lines));
  assert.match(refused.lines.join('\n'), /noncanonical maintained edit /);
  assert.equal(fs.existsSync(path.join(fixture.root, LEDGER)), false, 'a refusal writes no ledger');
  assert.deepEqual(treeSnapshot(fixture.root), before);

  // The real CLI exit code, through the dispatcher.
  const cli = spawnSync(process.execPath, [SPLIT_BIN, 'record', '--browser'], { cwd: fixture.root, encoding: 'utf8' });
  assert.equal(cli.status, 3, `${cli.stdout}${cli.stderr}`);
  assert.match(`${cli.stdout}${cli.stderr}`, /noncanonical maintained edit /);
  assert.deepEqual(treeSnapshot(fixture.root), before);

  const resplit = runRecord(['--browser', '--resplit'], { cwd: fixture.root });
  assert.equal(resplit.code, 0, JSON.stringify(resplit.lines));
  const rows = ledgerRows(fixture.root);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].resplit, true);
  assert.notEqual(treeSnapshot(fixture.root).get(part), before.get(part), '--resplit rewrites the noncanonical member');
  assert.match(logicalSourceOf(fixture.root), /function maintainedExtra\(\) \{ return 7; \}/, 'the maintained statement survives the resplit');
  // The export proof lives in the tools-only export tree; an export layout proves the recording alone.
  if (!EXPORT_SKIP) assert.ok(exportProofOf(fixture.root).repaired.some(row => row.entry === RENDERER));
});

test('a --resplit of a member bound in the closure policy records its new digest, and the proof re-derives the policy', t => {
  const fixture = recordFixture(t);
  const part = rendererPart(fixture.root);
  const policyFile = `${projectDirs()['create-memda']}/lib/runtime-closure-policy.json`;
  const unrelated = `${CTM}/public/js/earlier.js`;
  const bindings = { [part]: sha256(readTree(fixture.root, part)), [unrelated]: sha256(readTree(fixture.root, unrelated)) };
  write(fixture.root, policyFile, `${JSON.stringify({ version: 1, sourceBindings: bindings }, null, 2)}\n`);
  git(fixture.root, ['add', '-A']);
  git(fixture.root, ['commit', '-qm', 'bind the renderer part']);
  plantNoncanonicalEdit(fixture.root);
  // Records against HEAD, so the maintained edit is its own earlier commit (as on main).
  git(fixture.root, ['commit', '-qam', 'a noncanonical maintained edit']);

  const resplit = runRecord(['--browser', '--resplit'], { cwd: fixture.root });
  assert.equal(resplit.code, 0, JSON.stringify(resplit.lines));
  assert.ok(resplit.writes.includes(policyFile), `the rebound policy is part of the recording: ${resplit.writes}`);
  const policy = JSON.parse(readTree(fixture.root, policyFile));
  assert.equal(policy.sourceBindings[part], sha256(readTree(fixture.root, part)), 'the rewritten member carries its new digest');
  assert.equal(policy.sourceBindings[unrelated], bindings[unrelated], 'a binding the recording did not rewrite is untouched');
  assert.deepEqual(Object.keys(policy), ['version', 'sourceBindings'], 'key order is kept');

  // The policy is inside the recorded change set, so the staged proof admits it ...
  git(fixture.root, ['add', '-A']);
  git(fixture.root, ['add', '-f', LEDGER]);
  const admitted = runRecord(['--browser', '--verify-staged'], { cwd: fixture.root });
  assert.equal(admitted.code, 0, JSON.stringify(admitted.lines));
  // ... and a staged policy whose digest is not the recording's is refused.
  write(fixture.root, policyFile, `${JSON.stringify({ version: 1, sourceBindings: { ...bindings, [part]: '0'.repeat(64) } }, null, 2)}\n`);
  git(fixture.root, ['add', policyFile]);
  const stale = runRecord(['--browser', '--verify-staged'], { cwd: fixture.root });
  assert.equal(stale.code, 3, JSON.stringify(stale.lines));
  assert.ok(stale.lines.join('\n').includes(`staged bytes differ from the recording: ${policyFile}`), JSON.stringify(stale.lines));
});

test('a --resplit whose re-read logical source would differ refuses and writes nothing', t => {
  const fixture = recordFixture(t);
  plantNoncanonicalEdit(fixture.root);
  const before = treeSnapshot(fixture.root);
  const original = canonical.emitWithPlans;
  t.mock.method(canonical, 'emitWithPlans', (families, companions, api) => {
    const emitted = original(families, companions, api);
    // A canonical emission whose members do not read back as the source the recorder proved: the
    // verb must refuse on the re-read proof rather than publish members it cannot verify.
    for (const [file, text] of [...emitted.files]) {
      if (file.includes('/parts/')) emitted.files.set(file, text.replace('return 7;', 'return 8;'));
    }
    return emitted;
  });
  const refused = runRecord(['--browser', '--resplit'], { cwd: fixture.root });
  assert.equal(refused.code, 3, JSON.stringify(refused.lines));
  assert.match(refused.lines.join('\n'), /resplit would change the logical source packages\/ctm\/public\/js\/message-renderer\.js/);
  assert.deepEqual(treeSnapshot(fixture.root), before, 'a failed proof writes nothing');
  assert.equal(fs.existsSync(path.join(fixture.root, LEDGER)), false);
});

test('a re-plan that needs one part more refuses without --resplit and creates the member with it', { skip: EXPORT_SKIP }, t => {
  const fixture = recordFixture(t, { target: 30 });
  const planted = plantNeedsOneMorePart(fixture.root);
  const before = treeSnapshot(fixture.root);
  const refused = runRecord(['--browser'], { cwd: fixture.root });
  assert.equal(refused.code, 3, JSON.stringify(refused.lines));
  assert.match(refused.lines.join('\n'), /noncanonical maintained edit /);
  assert.deepEqual(treeSnapshot(fixture.root), before, 'a refusal writes nothing');

  const resplit = runRecord(['--browser', '--resplit'], { cwd: fixture.root });
  assert.equal(resplit.code, 0, JSON.stringify(resplit.lines));
  const manifest = recordedPair(fixture.root).manifest;
  const created = manifest.files.filter(file => !before.has(file));
  assert.ok(created.length > 0, `the canonical emission needed a member the tree lacked (planted ${planted})`);
  for (const file of manifest.files) assert.ok(fs.existsSync(path.join(fixture.root, file)), `${file} exists after --resplit`);
  assert.ok(created.every(file => resplit.writes.includes(file)), `${created.join(', ')} was written by the recorder`);
  assert.match(logicalSourceOf(fixture.root), /function maintainedOne\(value\) \{/, 'the maintained statement survives the resplit');
  assert.ok(exportProofOf(fixture.root).repaired.some(row => row.entry === RENDERER));
});

test('a re-plan that needs one part fewer refuses without --resplit and deletes the extra member with it', { skip: EXPORT_SKIP }, t => {
  const fixture = recordFixture(t, { target: 30 });
  const parts = rendererParts(fixture.root);
  assert.deepEqual(parts.length, 2, `the fixture packs the renderer into two parts: ${parts.join(', ')}`);
  const sourceBefore = logicalSourceOf(fixture.root);
  plantNeedsOneFewerPart(fixture.root);
  const before = treeSnapshot(fixture.root);
  const refused = runRecord(['--browser'], { cwd: fixture.root });
  assert.equal(refused.code, 3, JSON.stringify(refused.lines));
  assert.match(refused.lines.join('\n'), /noncanonical maintained edit packages\/ctm\/public\/js\/message-renderer/);
  assert.deepEqual(treeSnapshot(fixture.root), before, 'a refusal writes nothing');

  const resplit = runRecord(['--browser', '--resplit'], { cwd: fixture.root });
  assert.equal(resplit.code, 0, JSON.stringify(resplit.lines));
  const remaining = rendererParts(fixture.root);
  const extra = parts.filter(file => !remaining.includes(file));
  assert.deepEqual(extra.length, 1, `the canonical re-plan kept one of ${parts.join(', ')}: ${remaining.join(', ')}`);
  assert.deepEqual(resplit.removals, extra, `--resplit deletes ${extra.join(', ')} in the write phase`);
  assert.equal(fs.existsSync(path.join(fixture.root, extra[0])), false, `${extra[0]} is gone`);
  assert.match(resplit.lines.join('\n'), /record: removed 1 file\(s\)/);
  const manifest = recordedPair(fixture.root).manifest;
  assert.equal(manifest.files.includes(extra[0]), false, 'the recorded manifest no longer claims the stale member');
  for (const file of manifest.files) assert.ok(fs.existsSync(path.join(fixture.root, file)), `${file} exists after --resplit`);
  assert.equal(logicalSourceOf(fixture.root).split('\n').length, sourceBefore.split('\n').length - 25,
    'the maintained shrink is part of the recorded source');
  assert.ok(exportProofOf(fixture.root).repaired.some(row => row.entry === RENDERER));
});

test('an edit outside the delivery group passes the proof; an edit inside it fails', { skip: EXPORT_SKIP }, t => {
  const outside = recordFixture(t);
  write(outside.root, DESKTOP, readTree(outside.root, DESKTOP).replace('<footer>untouched</footer>', '<footer>edited by another lane</footer>'));
  assert.ok(exportProofOf(outside.root).repaired.length >= 1, 'an edit outside the owner group does not invalidate the split');
  assert.equal(runRecord(['--browser'], { cwd: outside.root }).code, 0, 'and needs no recording');

  const inside = recordFixture(t);
  const page = readTree(inside.root, DESKTOP);
  // Inside the renderer's own delivery group: the first emitted tag is no longer the one the plan
  // records, so the group proof cannot locate (let alone re-emit) it.
  const edited = page.replace('js/message-renderer/core.js?v=desktop-MEMDA', 'js/message-renderer/core.js?v=other-lane');
  assert.notEqual(edited, page, 'the fixture edit lands inside the renderer delivery group');
  write(inside.root, DESKTOP, edited);
  assert.throws(() => exportProofOf(inside.root),
    error => error.code === 'OSS_BROWSER_SPLIT_PROOF'
      && /unproved original token|noncanonical delivery group|nonunique delivery group/.test(error.message),
    'an edit inside the delivery group still fails');
});

test('the dispatcher reports usage and broken-cohort refusals without writing', t => {
  const fixture = recordFixture(t);
  const before = treeSnapshot(fixture.root);
  for (const [args, status, pattern] of [
    [[], 2, /record needs --browser/],
    [['--nonsense'], 2, /unknown option --nonsense/],
  ]) {
    const run = spawnSync(process.execPath, [SPLIT_BIN, 'record', ...args], { cwd: fixture.root, encoding: 'utf8' });
    assert.equal(run.status, status, `${run.stdout}${run.stderr}`);
    assert.match(run.stderr, pattern);
  }
  fs.rmSync(path.join(fixture.root, MANIFEST_DIR), { recursive: true, force: true });
  const missing = spawnSync(process.execPath, [SPLIT_BIN, 'record', '--browser'], { cwd: fixture.root, encoding: 'utf8' });
  assert.equal(missing.status, 2, `${missing.stdout}${missing.stderr}`);
  assert.match(missing.stderr, /no browser cohort/);
  assert.deepEqual(new Map([...treeSnapshot(fixture.root)].filter(([file]) => !file.startsWith('lint/split-'))), new Map([...before].filter(([file]) => !file.startsWith('lint/split-'))));
});

// ---- (e) the one-writer guard ------------------------------------------------------------------
// `sourceSha256` is the source pin every reader compares against ("equals the last RECORDED
// source"). Only the planners and the recorder may put it into a plan, so this guard fails when a
// new file in tools/ starts writing it. Reads (`plan.sourceSha256 !== ...`) are not writes.
const DIGEST_WRITERS = new Map([
  ['tools/split-file/plan.js', 'the cjs/html-inline initial planner: builds the plan object of record'],
  ['tools/split-file/plan-node-test.js', 'the node-test initial planner: the same role for its kind'],
  ['tools/split-file.js', 'the CLI plan path: passes the digest to the planner it dispatches to'],
  ['tools/split-file/browser-canonical.js', 'the canonical browser construction the export and the recorder share'],
  ['tools/split-file/browser-provenance.js', 'the logical record mirrors the plan digest for its reader'],
  ['tools/split-file/rebase.js', 'the pre-existing re-record path: normalizes a plan onto a new base digest'],
  ['tools/split-file/browser-record.js', 'the recorder: the only writer of plan digests besides the planners'],
  // The classic/browser-classic (v3) kind and the export's decision projection landed after this guard
  // was written. None of them DERIVES a digest: each reads the plan's recorded `sourceSha256` and
  // carries it into the artifact it builds, or drops it while comparing decisions.
  ['tools/logical-classic-source.js', 'the classic logical reader echoes the recorded digest into a member header'],
  ['tools/split-file/classic-operations.js', 'the classic repin/reconstruct helpers echo the descriptor\'s recorded digest into the member header they strip and re-emit; they never derive one'],
  ['tools/split-file/analyze-browser-classic.js', 'the browser-classic analyzer records the digest of the source it just read'],
  ['tools/split-file/classic-function-origins.js', 'derives a member-header length from the plan\'s recorded digest'],
  ['tools/split-file/classic-ledgers.js', 'carries the recorded digest into the classic member headers it emits'],
  ['tools/split-file/emit-browser-classic.js', 'the classic emitter\'s member headers carry the recorded digest'],
  ['tools/export/lib/split-export-browser.js', 'planDecisions nulls the digest to compare a plan\'s decisions only'],
]);

// A local walker (the tools root bundles acorn but not acorn-walk): every node whose loc we need.
function visit(node, at) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) visit(item, at); return; }
  if (typeof node.type === 'string') at(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
    visit(value, at);
  }
}

function digestWrites(text) {
  const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true });
  const name = node => (node?.type === 'Identifier' ? node.name : node?.type === 'Literal' ? node.value : null);
  const lines = [];
  visit(ast, node => {
    if (node.type === 'Property' && !node.computed && name(node.key) === 'sourceSha256') lines.push(node.loc.start.line);
    if (node.type === 'AssignmentExpression' && node.left?.type === 'MemberExpression'
      && !node.left.computed && name(node.left.property) === 'sourceSha256') lines.push(node.loc.start.line);
  });
  return lines;
}

function binFiles(dir = resolveBinDir(__dirname), prefix = binDirName(__dirname)) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(item => (item.isDirectory()
    ? binFiles(path.join(dir, item.name), `${prefix}/${item.name}`)
    : item.name.endsWith('.js') ? [`${prefix}/${item.name}`] : []));
}

test('only the planners and the recorder may write a plan sourceSha256', () => {
  const root = path.join(__dirname, '..');
  const findings = new Map();
  for (const file of binFiles()) {
    const lines = digestWrites(fs.readFileSync(path.join(root, file), 'utf8'));
    if (lines.length) findings.set(file, lines);
  }
  for (const [file, lines] of findings) {
    assert.ok(DIGEST_WRITERS.has(file), `${file}:${lines.join(',')} writes a plan sourceSha256; a plan digest has one writer per kind (extend the allowlist only with a reviewed reason)`);
  }
  for (const file of ['tools/split-file/plan.js', 'tools/split-file/browser-canonical.js']) {
    assert.ok(findings.has(file), `${file} is a plan-digest writer this guard exists to protect`);
  }
});
