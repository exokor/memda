'use strict';
// @test-inputs: ../tools/layout-literal-lint.js
// tools/layout-literal-lint.js: a TEST file that spells the tools layout in a string literal fails.
// The fixtures below never spell the layout themselves -- the directory names the lint must report
// come from projectDirs()/binDirName(), exactly as a rewritten test takes them -- so this test file
// stays clean under its own lint.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { binDirName, binScript, resolveRepoRoot } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const {
  scanFile, relocateBaselineDocument, baselineDocument, serializeBaseline,
} = require('../tools/layout-literal-lint.js');

const LINT = binScript('layout-literal-lint.js', __dirname);
const ROOT = resolveRepoRoot(__dirname);
const BIN_NAME = binDirName(__dirname);
const CTM_DIR = projectDirs(ROOT).ctm;
const AGENT_DIR = projectDirs(ROOT)['memda'];
const INSTALLER_DIR = projectDirs(ROOT)['create-memda'];
const SHARED_DIR = projectDirs(ROOT)['shared-storage'];
const BASELINE = 'lint/layout-literal-baseline.json';
// The literal argument list a fixture spells for a directory: one arg per path component.
const argsFor = (dir) => dir.split('/').map((component) => `'${component}'`).join(', ');
// The exact failure line the lint prints for a site.
const hit = (file, line, rule, literal) => `${file}:${line} ${rule} ${JSON.stringify(literal)}`;

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

// A fake repository: `files` maps a repo-relative path to its source text. Outside a git work tree
// (this temp dir) the lint falls back to a filesystem walk, which is also how it sees a new file.
function writeFiles(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-literal-lint-'));
  tmpRoots.push(root);
  writeFiles(root, files);
  return root;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

// A committed fixture repo: inside a work tree the lint takes its file list from git (the cached
// files AND the untracked, non-ignored ones), never from the walk the temp-dir fixtures above use.
function makeGitRepo(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'layout-literal-git-')));
  tmpRoots.push(root);
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'fixture']);
  return root;
}

function runLint(root, extra = []) {
  const res = spawnSync(process.execPath, [LINT, '--root', root, ...extra], { encoding: 'utf8' });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

test('rules 1-3 fire per literal, one rule each, with file:line', () => {
  const root = makeRepo({
    'tests/a.test.js': [
      "const path = require('path');",
      `const lock = '${CTM_DIR}/package-lock.json';`, // rule 1: a project directory prefix
      `const exact = '${AGENT_DIR}';`, // rule 1: the directory itself
      `const installer = '${INSTALLER_DIR}';`, // rule 1: the installer project too
      `const nested = 'a/${CTM_DIR}/${AGENT_DIR}/b';`, // rule 3: contained, not a prefix
      `const joined = path.join(root, ${argsFor(BIN_NAME)}, 'x.js');`, // rule 2: a segment argument
      `const shared = path.resolve(root, '${SHARED_DIR}', 'lockfiles.js');`, // rule 2 via shared
      `const spec = path.join(root, '${BIN_NAME}/lib-repo-layout.js');`, // rule 2: the `<bin>/x` prefix
      '',
    ].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 1, r.out);
  for (const line of [
    hit('tests/a.test.js', 2, 'project-literal', `${CTM_DIR}/package-lock.json`),
    hit('tests/a.test.js', 3, 'project-literal', AGENT_DIR),
    hit('tests/a.test.js', 4, 'project-literal', INSTALLER_DIR),
    hit('tests/a.test.js', 5, 'path-contains', `a/${CTM_DIR}/${AGENT_DIR}/b`),
    hit('tests/a.test.js', 6, 'join-segment', BIN_NAME),
    hit('tests/a.test.js', 7, 'join-segment', SHARED_DIR),
    hit('tests/a.test.js', 8, 'join-segment', `${BIN_NAME}/lib-repo-layout.js`),
  ]) {
    assert.ok(r.out.includes(line), `missing ${line}\n${r.out}`);
  }
});

test('comments, relative requires, non-join literals and non-test files are not hits', () => {
  const root = makeRepo({
    'tests/b.test.js': [
      "const path = require('path');",
      "const label = '" + BIN_NAME + "';", // a data value, not a join argument
      `const project = '${CTM_DIR}';`, // the ONE hit in this fixture (rule 1)
      `// path.join(root, ${argsFor(BIN_NAME)}, 'x.js') and '${CTM_DIR}/package-lock.json'`,
      `/* '${AGENT_DIR}/${BIN_NAME}' is the shape the export moves */`,
      `require('../../${BIN_NAME}/x.js');`,
      `require('../../${SHARED_DIR}/lockfiles.js');`,
      '',
    ].join('\n'),
    'lib/c.js': [`const x = '${CTM_DIR}/package-lock.json';`, ''].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 1, r.out); // line 3 is a real hit; nothing else may be
  assert.ok(r.out.includes(hit('tests/b.test.js', 3, 'project-literal', CTM_DIR)), r.out);
  assert.equal(r.out.match(/^tests\/b\.test\.js:\d+ /gm).length, 1, r.out);
  assert.ok(!/^lib\/c\.js:/m.test(r.out), `a file outside the test tree is not scanned\n${r.out}`);
});

test('a *.test.js / *.spec.js file anywhere is in scope, a bare .js is not', () => {
  const root = makeRepo({
    'src/thing.spec.js': [`const x = '${AGENT_DIR}/brain.js';`, ''].join('\n'),
    'src/thing.js': [`const x = '${AGENT_DIR}/brain.js';`, ''].join('\n'),
  });
  const r = runLint(root);
  assert.equal(r.status, 1, r.out);
  assert.ok(r.out.includes(hit('src/thing.spec.js', 1, 'project-literal', `${AGENT_DIR}/brain.js`)), r.out);
  assert.ok(!/^src\/thing\.js:/m.test(r.out), r.out);
});

test('--write records the counts and the recorded tree then passes', () => {
  const root = makeRepo({
    'tests/e.test.js': [
      `const a = '${CTM_DIR}/package-lock.json';`,
      `const b = path.join(root, ${argsFor(BIN_NAME)}, 'x.js');`,
      '',
    ].join('\n'),
  });
  const baseline = path.join(root, BASELINE);
  const written = runLint(root, ['--write']);
  assert.equal(written.status, 0, written.out);
  assert.ok(written.out.includes(`wrote 2 file/rule row(s), 2 literal site(s) to ${baseline}`), written.out);
  const rows = JSON.parse(fs.readFileSync(baseline, 'utf8')).counts;
  assert.deepEqual(rows, [
    { file: 'tests/e.test.js', rule: 'join-segment', count: 1 },
    { file: 'tests/e.test.js', rule: 'project-literal', count: 1 },
  ]);
  const checked = runLint(root);
  assert.equal(checked.status, 0, checked.out);
  // A fixture root outside git has no merge-base: each of the tools tree's export views says so on its
  // own line (the destination tree has no export view, so the lines are optional).
  assert.match(checked.out, /^(?:layout-literal-lint: export view SKIPPED -- .*\n)?(?:layout-literal-lint: resolve-literal export view SKIPPED -- .*\n)?ok: layout-literal-lint: 1 test file\(s\) under .* 2 baselined\n$/);
});

test('the ratchet fails a new hit and names it, and a baselined one going away shrinks', () => {
  const file = 'tests/f.test.js';
  const first = `const a = '${CTM_DIR}/package-lock.json';\n`;
  const second = `const b = path.join(root, ${argsFor(BIN_NAME)}, 'y.js');\n`;
  const root = makeRepo({ [file]: first });
  assert.equal(runLint(root, ['--write']).status, 0);
  assert.match(JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, BASELINE), 'utf8')).counts), /"count":1/);

  fs.appendFileSync(path.join(root, file), second);
  const grown = runLint(root);
  assert.equal(grown.status, 1, grown.out);
  assert.ok(grown.out.includes(hit(file, 2, 'join-segment', BIN_NAME)), grown.out);

  // Record both, then take the baselined one away: one site fewer than recorded is still a pass, and
  // the summary says the baseline may shrink (its update path is --write).
  assert.equal(runLint(root, ['--write']).status, 0);
  fs.writeFileSync(path.join(root, file), second);
  const shrunk = runLint(root);
  assert.equal(shrunk.status, 0, shrunk.out);
  assert.match(shrunk.out, /baseline can shrink by 1 site\(s\); regenerate with --write/);
});

test('--report prints every site with per-rule and per-project totals and exits 0', () => {
  const root = makeRepo({
    'tests/g.test.js': [
      `const a = '${CTM_DIR}/package-lock.json';`,
      `const b = path.join(root, ${argsFor(BIN_NAME)}, 'x.js');`,
      '',
    ].join('\n'),
  });
  const r = runLint(root, ['--report']);
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(hit('tests/g.test.js', 1, 'project-literal', `${CTM_DIR}/package-lock.json`)), r.out);
  assert.ok(r.out.includes(hit('tests/g.test.js', 2, 'join-segment', BIN_NAME)), r.out);
  assert.match(r.out, /--report 2 literal site\(s\) in 1 of 1 test file\(s\)/);
  assert.match(r.out, /--report by rule: join-segment=1 project-literal=1/);
  assert.match(r.out, /--report by project: root=2/);
});

test('inside a work tree the git listing includes an untracked test file, excludes an ignored one, and survives a deleted one', () => {
  const root = makeGitRepo({
    '.gitignore': 'tests/ignored/\n',
    'tests/clean.test.js': `const ok = 'not a layout name';\n`,
    'tests/gone.test.js': `const gone = '${CTM_DIR}/package-lock.json';\n`,
  });
  fs.mkdirSync(path.join(root, 'tests/ignored'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/ignored/bad.test.js'), `const ignored = '${CTM_DIR}/x';\n`);
  fs.writeFileSync(path.join(root, 'tests/new.test.js'), `const fresh = '${AGENT_DIR}/brain.js';\n`);
  fs.rmSync(path.join(root, 'tests/gone.test.js')); // still in the index; gone from the work tree
  const r = runLint(root);
  assert.equal(r.status, 1, r.out);
  assert.ok(r.out.includes(hit('tests/new.test.js', 1, 'project-literal', `${AGENT_DIR}/brain.js`)), r.out);
  assert.ok(!/tests\/ignored\//.test(r.out), r.out);
  assert.ok(!/tests\/gone\.test\.js:/.test(r.out), r.out);
});

test('an explicit file list is honoured, and a missing one is not a crash', () => {
  const root = makeRepo({
    'tests/h.test.js': [`const a = '${AGENT_DIR}/brain.js';`, ''].join('\n'),
    'tests/i.test.js': [`const b = '${CTM_DIR}/x';`, ''].join('\n'),
  });
  const res = spawnSync(process.execPath, [LINT, '--root', root, '--', 'tests/h.test.js', 'tests/gone.test.js'], { encoding: 'utf8' });
  const out = `${res.stdout}${res.stderr}`;
  assert.equal(res.status, 1, out);
  assert.ok(out.includes(hit('tests/h.test.js', 1, 'project-literal', `${AGENT_DIR}/brain.js`)), out);
  assert.ok(!out.includes('tests/i.test.js'), out);
});

// ---------------------------------------------------------------------------------------------
// The splitter's `--relocate-baseline` -- the pure cases below drive the SAME exported
// function the CLI path calls -- the hits come from the real scanFile, never from a hand-counted
// number -- so a red case here is a red CLI, and no child process is needed to say so.
// ---------------------------------------------------------------------------------------------

const GRAPH_ENTRY = `${CTM_DIR}/tests/widget-graph.test.js`;
const GRAPH_DIR = `${CTM_DIR}/tests/widget-graph`;
const GRAPH_PART = `${GRAPH_DIR}/parts/01.js`;
const GRAPH_INIT = `${GRAPH_DIR}/init/01.js`;
const GRAPH_OTHER = 'tests/unrelated.test.js';
// `<source>=<dest>,...` exactly as relocationSpecFor() hands it to the CLI for a root-relative entry.
const GRAPH_SPEC = `${GRAPH_ENTRY}=${GRAPH_DIR}/parts,${GRAPH_DIR}/init`;
const GRAPH_NOTE = 'fixture: the root layout ledger as the graph split recorded it';
// A top-level field this lint does not interpret: the writer must carry it through instead of
// rebuilding the document from the keys it knows.
const GRAPH_META = { generatedBy: 'fixture-splitter', reviewed: false };
// The same for a ROW: the unrelated row's annotation is not this lint's business, and a rewrite must
// not drop it.
const GRAPH_OTHER_NOTE = 'kept: unrelated row annotation';

// The ledger as the split's PARENT recorded it: two cohort rows on the entry, one unrelated row.
function graphBaseline() {
  return {
    version: 1,
    note: GRAPH_NOTE,
    meta: GRAPH_META,
    rules: { 'project-literal': 'fixture', 'join-segment': 'fixture' },
    counts: [
      { file: GRAPH_ENTRY, rule: 'project-literal', count: 1 },
      { file: GRAPH_ENTRY, rule: 'join-segment', count: 1 },
      { file: GRAPH_OTHER, rule: 'project-literal', count: 1, note: GRAPH_OTHER_NOTE },
    ],
  };
}

// Live cohort hits of a given per-rule shape: the arithmetic reads `{file, rule}` and counts them, so a
// shape is all these cases need.
function graphHits(projectLiterals, joinSegments) {
  return [
    ...Array.from({ length: projectLiterals }, () => ({ file: GRAPH_PART, rule: 'project-literal' })),
    ...Array.from({ length: joinSegments }, () => ({ file: GRAPH_INIT, rule: 'join-segment' })),
  ];
}

// The refusal message, or an error: a case that expects a refusal must say WHICH one it got.
function graphRefusal(run) {
  try {
    run();
  } catch (error) {
    return error.message;
  }
  throw new Error('expected the relocation to refuse');
}

const GRAPH_PART_SRC = `const lock = '${CTM_DIR}/package-lock.json';\n`;
const GRAPH_INIT_SRC = `const joined = path.join(root, ${argsFor(BIN_NAME)}, 'x.js');\n`;
const GRAPH_OTHER_SRC = `const unrelated = '${AGENT_DIR}/brain.js';\n`;

test('relocateBaselineDocument moves the cohort ceiling onto the emitted files and keeps every other row', () => {
  const baseline = graphBaseline();
  const before = JSON.stringify(baseline);
  const hits = [
    ...scanFile(GRAPH_PART, GRAPH_PART_SRC),
    ...scanFile(GRAPH_INIT, GRAPH_INIT_SRC),
    ...scanFile(GRAPH_OTHER, GRAPH_OTHER_SRC),
  ];
  assert.deepEqual(hits.map((entry) => [entry.file, entry.rule]), [
    [GRAPH_PART, 'project-literal'],
    [GRAPH_INIT, 'join-segment'],
    [GRAPH_OTHER, 'project-literal'],
  ], 'the live scan, not a hand-counted number, is what the relocation moves');

  const next = relocateBaselineDocument(baseline, hits, GRAPH_SPEC);
  // Source rows gone, cohort rows rebuilt from the scan, the unrelated row untouched -- including the
  // annotation this lint does not interpret.
  assert.deepEqual(next.counts, [
    { file: GRAPH_INIT, rule: 'join-segment', count: 1 },
    { file: GRAPH_PART, rule: 'project-literal', count: 1 },
    { file: GRAPH_OTHER, rule: 'project-literal', count: 1, note: GRAPH_OTHER_NOTE },
  ]);
  // Top-level metadata is preserved -- the known fields AND the ones this lint does not interpret -- and
  // the cohort's recorded ceilings are per rule.
  assert.equal(next.version, 1);
  assert.equal(next.note, GRAPH_NOTE);
  assert.deepEqual(next.rules, baseline.rules);
  assert.deepEqual(next.meta, GRAPH_META);
  assert.deepEqual(next.relocations, [{
    source: GRAPH_ENTRY,
    destinations: [`${GRAPH_DIR}/parts`, `${GRAPH_DIR}/init`],
    ceilings: { 'join-segment': 1, 'project-literal': 1 },
  }]);
  assert.equal(JSON.stringify(baseline), before, 'the helper is pure: the document handed in is untouched');
  // The serialization stays one row per line, so a ~1400-row ledger still diffs by row, and every field
  // the document carries -- uninterpreted top-level metadata, the recorded relocation, the unrelated
  // row's annotation -- survives the round trip.
  const text = serializeBaseline(next);
  assert.match(text, /"counts": \[\n    \{"file":"[^"]+","rule":"[^"]+","count":\d+[^\n]*\},\n/);
  // The unknown top-level field is WRITTEN (before the recorded relocation, in the document's own order).
  assert.match(text, /\n  "meta": \{\n    "generatedBy": "fixture-splitter",\n    "reviewed": false\n  \},\n  "relocations": \[/);
  assert.equal(text.includes(GRAPH_OTHER_NOTE), true, 'the row annotation is written, not dropped');
  assert.deepEqual(JSON.parse(text), next);
});

test('the relocation refuses cohort growth rule by rule, a lost source, and an unrelated row it never touched', () => {
  const document = graphBaseline();
  assert.deepEqual(relocateBaselineDocument(document, graphHits(1, 1), GRAPH_SPEC).counts, [
    { file: GRAPH_INIT, rule: 'join-segment', count: 1 },
    { file: GRAPH_PART, rule: 'project-literal', count: 1 },
    { file: GRAPH_OTHER, rule: 'project-literal', count: 1, note: GRAPH_OTHER_NOTE },
  ]);
  // Three cohort hits, one rule over its own ceiling each time: neither rule may spend the other's.
  assert.throws(() => relocateBaselineDocument(document, graphHits(2, 1), GRAPH_SPEC),
    /would grow project-literal: cohort count 2 exceeds ceiling 1/);
  assert.throws(() => relocateBaselineDocument(document, graphHits(1, 2), GRAPH_SPEC),
    /would grow join-segment: cohort count 2 exceeds ceiling 1/);
  // The one failure the splitter recognises as "already relocated" (an idempotent verify re-run): the
  // source row is gone from the ledger and the live tree no longer holds it either.
  const relocated = { ...document, counts: [{ file: GRAPH_OTHER, rule: 'project-literal', count: 1 }] };
  assert.throws(() => relocateBaselineDocument(relocated, graphHits(1, 1), GRAPH_SPEC),
    /source is absent from baseline/);
  assert.throws(() => relocateBaselineDocument(baselineDocument([]), graphHits(1, 1), GRAPH_SPEC),
    /source is absent from baseline/);
  // ONLY the cohort is rewritten: an unrelated row keeps its recorded count even when the live scan
  // shows more, so no split can forgive growth outside the cohort it moved.
  const grown = [...graphHits(1, 1), ...Array.from({ length: 4 }, () => ({ file: GRAPH_OTHER, rule: 'project-literal' }))];
  const next = relocateBaselineDocument(document, grown, GRAPH_SPEC);
  assert.deepEqual(next.counts.find((row) => row.file === GRAPH_OTHER),
    { file: GRAPH_OTHER, rule: 'project-literal', count: 1, note: GRAPH_OTHER_NOTE });
});

test('a relocation refuses to launder a forged per-file allowance into a fresh recorded ceiling', () => {
  // The ledger already RECORDS this relocation (ceiling 1 per rule); `stored` supplies the rows as a
  // hand edit left them.
  const recorded = {
    source: GRAPH_ENTRY,
    destinations: [`${GRAPH_DIR}/parts`, `${GRAPH_DIR}/init`],
    ceilings: { 'join-segment': 1, 'project-literal': 1 },
  };
  const stored = (rows) => ({ ...graphBaseline(), counts: rows, relocations: [recorded] });
  const honest = stored([
    { file: GRAPH_INIT, rule: 'join-segment', count: 1 },
    { file: GRAPH_PART, rule: 'project-literal', count: 1 },
  ]);

  // A child row forged ABOVE the recorded ceiling: the fresh ceiling would be derived from it, so the
  // relocation must refuse -- and refuse with the CEILING, not with a missing source.
  const forgedMessage = graphRefusal(() => relocateBaselineDocument(stored([
    { file: GRAPH_INIT, rule: 'join-segment', count: 1 },
    { file: GRAPH_PART, rule: 'project-literal', count: 5 },
  ]), graphHits(1, 1), GRAPH_SPEC));
  assert.match(forgedMessage, /project-literal cohort count 5 exceeds ceiling 1/);
  assert.doesNotMatch(forgedMessage, /source is absent/);

  // An honest ledger cannot be relocated over a LIVE cohort that already outgrew the recorded ceiling.
  const grownMessage = graphRefusal(() => relocateBaselineDocument(honest, graphHits(3, 1), GRAPH_SPEC));
  assert.match(grownMessage, /project-literal cohort count 3 exceeds ceiling 1/);
  assert.doesNotMatch(grownMessage, /source is absent/);

  // The splitter's idempotent re-run is untouched by that guard: an already-relocated cohort that sits
  // at its ceiling still reports the generic skip the caller recognises.
  assert.throws(() => relocateBaselineDocument(honest, graphHits(1, 1), GRAPH_SPEC),
    /source is absent from baseline/);
});
