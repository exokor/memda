'use strict';

// tools/design-tag-lint.js: the bare-design-tag ratchet (the "describe what the code does" rule) and
// its bare-reference detector (the "do not point at a private document" rule). Proves the grammar's
// contexts (a comment, a test title, an identifier, a §-section, a round marker only in a comment),
// the functional-id / kept-file / kept-line exemptions, the ratchet arithmetic (a new file and a
// raised count both fail, a lowered count is only stale), the baseline round-trip, and — through the
// REAL bin on a temp project — that a hit is reported as `path:line` plus the fix hint.
//
// The bare-reference half proves the same shape: a hit in a comment and in a string, a hit masked
// inside a URL, the built-in generic-English exclusions, a `bareRefAllow` line/pattern exemption, a
// `bareRefSkipPaths` glob, its own ratchet (a rise fails, a cleaned file is only stale), and that the
// tag detector is unchanged beside it.
//
// Fixture text and every label it carries are assembled at RUN TIME from fragments, so this file
// itself holds no bare design tag; the bare-reference phrases the cases exercise are likewise
// fragments, and lint/design-tag.config.json additionally skips this file so its own example lines
// never count. Fixture sources only; the one real-tree assertion re-reads the repo's own config and
// baselines.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const {
  findHits, countsOf, check, readBaseline, writeBaseline, loadConfig, scanTree, isNonTag,
  findBareRefs, matchBareRefs, bareCountsOf, countedBareRefs, checkBareRefs, isBareRefExemptFile,
} = require('../tools/design-tag-lint');

const BIN = binScript('design-tag-lint.js', __dirname);
const REPO_ROOT = path.resolve(__dirname, '..');

// Assemble a label from fragments so no bare tag is written down in this file.
const label = (...parts) => parts.join('');
const PACKAGE = label('W', 'P', '-', '3'); // the work-package shape
const DECISION = label('D', '-', '1', '7'); // the decision shape
const ACCEPT = label('A', 'C', '-', '4', 'e'); // the acceptance shape
const ROUND = label('R', '3'); // the round marker
const SECTION = label('§', '6', '.', '5'); // the section pointer

// Bare references, likewise assembled at run time.
const bare = (...parts) => parts.join(' ');
const BARE_DET = bare('the', 'design', 'doc'); // determiner form
const BARE_FREE = bare('design', 'notes'); // free form
const BARE_WP = bare('this', 'work', 'package'); // determiner + work package
const BARE_WP_HYPHEN = ['work', 'package'].join('-'); // the hyphenated free form

function config(overrides = {}) {
  return {
    roots: ['src'],
    exclude: ['node_modules'],
    functionalIds: [],
    keptFiles: [],
    keptLines: [],
    fixtures: [],
    ...overrides,
  };
}

/** `line:context:token+token` per hit — compact enough to assert with deepEqual. */
function hitsOf(text, rel) {
  return findHits(rel, text).map((row) => `${row.line}:${row.context}:${row.tokens.join('+')}`);
}

/** The same, for a bare reference, with its `kind` on the end. */
function bareHitsOf(text, rel) {
  return findBareRefs(rel, text).map((row) => `${row.line}:${row.context}:${row.tokens.join('+')}:${row.kind}`);
}

/* ── the grammar ─────────────────────────────────────────────────────────────────────────────── */

test('a label in a comment is a hit, in both comment forms, and plain code is not', () => {
  assert.deepEqual(hitsOf(`// keep ${PACKAGE} in mind\nconst x = 1;\n`, 'src/a.js'), [`1:comment:${PACKAGE}`]);
  assert.deepEqual(hitsOf(`/* ${DECISION} */\nconst x = 1;\n`, 'src/a.js'), [`1:comment:${DECISION}`]);
  assert.deepEqual(hitsOf('const x = 1;\n', 'src/a.js'), []);
});

test('a label in a test title is a hit (the title is a string)', () => {
  assert.deepEqual(hitsOf(`test('${ACCEPT} is refused', () => {});\n`, 'src/a.test.js'), [`1:string:${ACCEPT}`]);
  assert.deepEqual(hitsOf(`it("covers ${SECTION}", () => {});\n`, 'src/a.test.js'), [`1:string:${SECTION}`]);
});

test('a label inside an identifier is a hit, reported at its core', () => {
  const core = label('a', 'c', '4');
  const rows = findHits('src/a.js', `const ${core}State = 1;\n`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].line, 1);
  assert.equal(rows[0].context, 'identifier');
  assert.deepEqual(rows[0].tokens, [core]);
});

test('a section pointer is prose; a bare round marker counts only in a comment', () => {
  assert.equal(findHits('docs/notes.md', `See ${SECTION} for the rule.\n`).length, 1);
  assert.equal(findHits('docs/notes.md', `Round ${ROUND} covers it.\n`).length, 0,
    'a round marker in prose is not counted');
  assert.equal(findHits('src/a.js', `// round ${ROUND}\n`).length, 1);
});

test('a label in a URL is masked and never a hit', () => {
  assert.equal(findHits('src/a.js', `const u = 'https://example.invalid/${PACKAGE}';\n`).length, 0);
  assert.equal(findHits('src/a.js', `// see https://example.invalid/x/${DECISION} for more\n`).length, 0);
});

/* ── exemptions ──────────────────────────────────────────────────────────────────────────────── */

test('a functional id is never a hit, and a config functionalIds pattern exempts its tokens', () => {
  assert.equal(isNonTag('sha-256'), true);
  assert.equal(isNonTag('gpt-5'), true);
  assert.equal(findHits('src/a.js', 'const h = "sha-256";\n').length, 0);
  const rel = 'src/a.js';
  const files = new Map([[rel, findHits(rel, `// needs ${label('G', '-', '6')}\n`)]]);
  assert.equal(files.get(rel).length, 1, 'the grammar sees it');
  assert.deepEqual(countsOf(files, config({ functionalIds: ['^G-\\d+$'] })), {}, 'the config drops it');
});

test('a kept file and a kept line are exempt from the ratchet', () => {
  const rel = 'src/pinned.js';
  const files = new Map([[rel, findHits(rel, `// ${PACKAGE}\n`)]]);
  assert.deepEqual(countsOf(files, config({ keptFiles: [{ path: rel, reason: 'byte-pinned' }] })), {});

  const two = new Map([['src/a.js', findHits('src/a.js', `// ${PACKAGE}\n// ${DECISION}\n`)]]);
  assert.deepEqual(countsOf(two, config()), { 'src/a.js': 2 });
  assert.deepEqual(
    countsOf(two, config({ keptLines: [{ path: 'src/a.js', line: 1, reason: 'only visible after decoding' }] })),
    { 'src/a.js': 1 },
  );
});

/* ── the ratchet ─────────────────────────────────────────────────────────────────────────────── */

test('the baseline cannot rise: a new file and a raised count both fail', () => {
  const files = new Map([
    ['src/a.js', [{ line: 1, tokens: [PACKAGE], context: 'comment' }]],
    ['src/b.js', [{ line: 1, tokens: [DECISION], context: 'comment' }]],
  ]);
  const baseline = { version: 1, files: { 'src/a.js': 1 } };
  const { failures, stale } = check({ counts: countsOf(files, config()), files, config: config(), baseline });
  assert.equal(stale.length, 0);
  assert.equal(failures.length, 1, 'only the un-baselined file fails');
  assert.match(failures[0], /^src\/b\.js: 1 design-tag hit\(s\) and the file is not in the baseline/);
  assert.match(failures[0], new RegExp(`src/b\\.js:1 ${DECISION}`), 'the failure names path:line and the tag');

  const grown = new Map([['src/a.js', [{ line: 1, tokens: [PACKAGE], context: 'comment' }, { line: 2, tokens: [ACCEPT], context: 'string' }]]]);
  const raised = check({ counts: countsOf(grown, config()), files: grown, config: config(), baseline });
  assert.equal(raised.failures.length, 1);
  assert.match(raised.failures[0], /2 design-tag hit\(s\) exceeds baseline ceiling 1 \(delta \+1\)/);
});

test('a cleaned file is reported as "can tighten", never as a failure', () => {
  const files = new Map([['src/a.js', [{ line: 1, tokens: [PACKAGE], context: 'comment' }]]]);
  const baseline = { version: 1, files: { 'src/a.js': 4, 'src/gone.js': 2 } };
  const { failures, stale } = check({ counts: countsOf(files, config()), files, config: config(), baseline });
  assert.deepEqual(failures, []);
  assert.deepEqual(stale, ['src/a.js 4->1', 'src/gone.js 2->0']);
});

test('--write-baseline round-trips and refuses to raise an existing count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-tag-baseline-'));
  const baselinePath = path.join(dir, 'design-tag-baseline.json');
  const cfg = config();
  const files = new Map([['src/a.js', findHits('src/a.js', `// ${PACKAGE}\n// ${DECISION}\n`)]]);
  const counts = countsOf(files, cfg);
  try {
    assert.deepEqual(writeBaseline({ counts, baseline: { version: 1, files: {} }, baselinePath, allowGrow: false }), { 'src/a.js': 2 });
    assert.deepEqual(readBaseline(baselinePath).files, { 'src/a.js': 2 });
    assert.deepEqual(
      check({ counts, files, config: cfg, baseline: readBaseline(baselinePath) }),
      { failures: [], stale: [] },
      'the round-tripped baseline accepts the same tree',
    );

    const grown = new Map([['src/a.js', findHits('src/a.js', `// ${PACKAGE}\n// ${DECISION}\n// ${ACCEPT}\n`)]]);
    assert.throws(
      () => writeBaseline({ counts: countsOf(grown, cfg), baseline: readBaseline(baselinePath), baselinePath, allowGrow: false }),
      /counts may not rise/,
    );
    assert.deepEqual(readBaseline(baselinePath).files, { 'src/a.js': 2 }, 'the file is left untouched');
    assert.deepEqual(
      writeBaseline({ counts: countsOf(grown, cfg), baseline: readBaseline(baselinePath), baselinePath, allowGrow: true }),
      { 'src/a.js': 3 },
      '--allow-grow is the escape hatch',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ── the CLI, through the real bin on a temp project ────────────────────────────────────────── */

function makeProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'design-tag-lint-'));
  fs.mkdirSync(path.join(root, 'lint'));
  fs.writeFileSync(path.join(root, 'lint', 'design-tag.config.json'), JSON.stringify({
    roots: ['src'], exclude: ['node_modules'], baselinePath: 'design-tag-baseline.json',
  }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function run(root, ...extra) {
  return spawnSync(process.execPath, [BIN, '--config', path.join(root, 'lint', 'design-tag.config.json'), ...extra], {
    encoding: 'utf8', cwd: REPO_ROOT,
  });
}

test('the bin exits 1 naming path:line and the fix hint, then 0 with a written baseline', () => {
  const root = makeProject({ 'src/a.js': `// ${PACKAGE} matters\nconst x = 1;\n` });
  try {
    const failed = run(root);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /src\/a\.js:1 /);
    assert.match(failed.stderr, new RegExp(PACKAGE));
    assert.match(failed.stderr, /describe what the code does/);

    const written = run(root, '--write-baseline');
    assert.equal(written.status, 0, written.stderr);
    assert.equal(run(root).status, 0, 'the temp tree now passes against its own baseline');

    // Through the CLI: one more hit in the SAME file fails even with the baseline in place.
    fs.writeFileSync(path.join(root, 'src', 'a.js'), `// ${PACKAGE} matters\n// ${DECISION} too\nconst x = 1;\n`);
    const grown = run(root);
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /exceeds baseline ceiling 1 \(delta \+1\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the real tree passes against both baselines', () => {
  const ctx = loadConfig(['--config', path.join(REPO_ROOT, 'lint', 'design-tag.config.json')]);
  const { files, bareFiles } = scanTree(ctx);
  const baseline = readBaseline(ctx.baselinePath);
  const { failures } = check({ counts: countsOf(files, ctx.config), files, config: ctx.config, baseline });
  assert.deepEqual(failures, [], `un-baselined or grown design tags:\n${failures.join('\n')}`);
  assert.ok(Object.keys(baseline.files).length > 0, 'the baseline is generated, not empty');

  const bareBaseline = readBaseline(ctx.bareRefBaselinePath, 'design-ref');
  const ref = checkBareRefs({ counts: bareCountsOf(bareFiles, ctx.config), files: bareFiles, config: ctx.config, baseline: bareBaseline });
  assert.deepEqual(ref.failures, [], `un-baselined or grown bare references:\n${ref.failures.join('\n')}`);
  assert.ok(Object.keys(bareBaseline.files).length > 0, 'the bare-ref baseline is generated, not empty');
});

/* ── the bare-reference detector ─────────────────────────────────────────────────────────────── */

test('a bare reference is a hit in a comment and in a string, and never in code', () => {
  assert.deepEqual(bareHitsOf(`// keep ${BARE_DET} in mind\nconst x = 1;\n`, 'src/a.js'), [`1:comment:${BARE_DET}:bare-ref`]);
  assert.deepEqual(bareHitsOf(`const s = '${BARE_FREE}';\n`, 'src/a.js'), [`1:string:${BARE_FREE}:bare-ref`]);
  assert.deepEqual(bareHitsOf(`See ${BARE_WP} for the rule.\n`, 'docs/n.md'), [`1:prose:${BARE_WP}:bare-ref`]);
  // A span-less code line (no comment, no string) is dropped.
  assert.deepEqual(findBareRefs('src/a.py', `x = ${BARE_DET}\n`), []);
});

test('a bare reference inside a URL is masked and never a hit', () => {
  assert.deepEqual(findBareRefs('src/a.js', `// see https://example.invalid/x/${BARE_WP_HYPHEN} for more\n`), []);
  assert.deepEqual(findBareRefs('src/a.js', `const u = 'https://example.invalid/${BARE_WP_HYPHEN}';\n`), []);
});

test('the hyphenated free form is caught, and the determiner form covers the long spelling', () => {
  assert.deepEqual(matchBareRefs(`see ${BARE_WP_HYPHEN} now`), [BARE_WP_HYPHEN]);
  assert.deepEqual(matchBareRefs('the work packages are filed'), ['the work packages']);
});

test('obvious generic English is never a bare reference', () => {
  assert.deepEqual(matchBareRefs('this is by design'), []);
  assert.deepEqual(matchBareRefs('the design system is ready'), []);
  assert.deepEqual(matchBareRefs('part of the design is done'), []);
  assert.deepEqual(matchBareRefs('frontend design notes'), []);
  assert.deepEqual(matchBareRefs('UI design notes'), []);
});

test('a bareRefAllow entry (by line or by pattern) exempts one hit from the ratchet', () => {
  const rel = 'src/a.js';
  const rows = findBareRefs(rel, `// ${BARE_DET}\n// ${BARE_FREE}\n`);
  assert.equal(rows.length, 2, 'the grammar sees both');
  const files = new Map([[rel, rows]]);
  assert.deepEqual(bareCountsOf(files, config()), { [rel]: 2 });
  assert.deepEqual(
    bareCountsOf(files, config({ bareRefAllow: [{ path: rel, line: 1, reason: 'synthetic fixture line' }] })),
    { [rel]: 1 },
  );
  assert.deepEqual(
    bareCountsOf(files, config({ bareRefAllow: [{ path: rel, pattern: 'design\\s+notes', reason: 'synthetic fixture line' }] })),
    { [rel]: 1 },
  );
  // An invalid pattern matches nothing and must not throw.
  assert.deepEqual(
    countedBareRefs(rel, rows, config({ bareRefAllow: [{ path: rel, pattern: '(', reason: 'invalid on purpose' }] })).length,
    2,
  );
});

test('a bareRefSkipPaths glob drops a whole file', () => {
  const rel = 'pkg/prompts/example.md';
  const files = new Map([[rel, findBareRefs(rel, `See ${BARE_FREE}.\n`)]]);
  assert.equal(files.get(rel).length, 1, 'the grammar sees it');
  assert.deepEqual(bareCountsOf(files, config()), { [rel]: 1 });
  const skipped = config({ bareRefSkipPaths: [{ path: 'pkg/prompts/**', reason: 'synthetic prompt text' }] });
  assert.equal(isBareRefExemptFile(rel, skipped), true);
  assert.deepEqual(bareCountsOf(files, skipped), {});
});

test('the bare-ref baseline cannot rise: a new file and a raised count both fail', () => {
  const files = new Map([
    ['src/a.js', [{ line: 1, tokens: [BARE_DET], context: 'comment', kind: 'bare-ref' }]],
    ['src/b.js', [{ line: 1, tokens: [BARE_FREE], context: 'comment', kind: 'bare-ref' }]],
  ]);
  const baseline = { version: 1, files: { 'src/a.js': 1 } };
  const { failures, stale } = checkBareRefs({ counts: bareCountsOf(files, config()), files, config: config(), baseline });
  assert.equal(stale.length, 0);
  assert.equal(failures.length, 1, 'only the un-baselined file fails');
  assert.match(failures[0], /^src\/b\.js: 1 bare design reference\(s\) and the file is not in the baseline/);
  assert.match(failures[0], new RegExp(`src/b\\.js:1 ${BARE_FREE}`), 'the failure names path:line and the phrase');

  const grown = new Map([['src/a.js', [
    { line: 1, tokens: [BARE_DET], context: 'comment', kind: 'bare-ref' },
    { line: 2, tokens: [BARE_FREE], context: 'comment', kind: 'bare-ref' },
  ]]]);
  const raised = checkBareRefs({ counts: bareCountsOf(grown, config()), files: grown, config: config(), baseline });
  assert.equal(raised.failures.length, 1);
  assert.match(raised.failures[0], /2 bare design reference\(s\) exceeds baseline ceiling 1 \(delta \+1\)/);
});

test('a cleaned bare-ref file is reported as "can tighten", never as a failure', () => {
  const files = new Map([['src/a.js', [{ line: 1, tokens: [BARE_DET], context: 'comment', kind: 'bare-ref' }]]]);
  const baseline = { version: 1, files: { 'src/a.js': 4, 'src/gone.js': 2 } };
  const { failures, stale } = checkBareRefs({ counts: bareCountsOf(files, config()), files, config: config(), baseline });
  assert.deepEqual(failures, []);
  assert.deepEqual(stale, ['src/a.js 4->1', 'src/gone.js 2->0']);
});

test('the tag detector is unchanged beside the bare-reference detector', () => {
  assert.deepEqual(hitsOf(`// ${PACKAGE}\n`, 'src/a.js'), [`1:comment:${PACKAGE}`]);
  assert.deepEqual(hitsOf(`// ${BARE_DET}\n`, 'src/a.js'), [], 'a bare reference is not a tag');
  const both = findHits('src/a.js', `// ${PACKAGE} and ${BARE_DET}\n`);
  assert.deepEqual(both.map((row) => row.tokens.join('+')), [PACKAGE]);
});

/* ── the bare-reference CLI, through the real bin on a temp project ──────────────────────────── */

test('the bin writes both baselines, marks the bare-ref kind, and fails on a ref rise', () => {
  const root = makeProject({ 'src/a.js': `// ${BARE_DET} matters\nconst x = 1;\n` });
  try {
    const failed = run(root);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /src\/a\.js:1 /);
    assert.match(failed.stderr, new RegExp(BARE_DET));
    assert.match(failed.stderr, /bare-ref/);

    const written = run(root, '--write-baseline');
    assert.equal(written.status, 0, written.stderr);
    assert.ok(fs.existsSync(path.join(root, 'lint', 'design-tag-baseline.json')), 'the tag baseline is written too');
    assert.ok(fs.existsSync(path.join(root, 'lint', 'design-ref-baseline.json')), 'the ref baseline is written');
    assert.equal(run(root).status, 0, 'the temp tree now passes against its own baselines');

    const report = run(root, '--report');
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /bare-ref hit\(s\)/);

    const parsed = JSON.parse(run(root, '--json').stdout);
    assert.equal(parsed.bareRefHits['src/a.js'][0].kind, 'bare-ref');
    assert.equal(parsed.bareRefCounts['src/a.js'], 1);

    // Through the CLI: one more hit in the SAME file fails even with the baseline in place.
    fs.writeFileSync(path.join(root, 'src', 'a.js'), `// ${BARE_DET} matters\n// ${BARE_FREE} too\nconst x = 1;\n`);
    const grown = run(root);
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /2 bare design reference\(s\) exceeds baseline ceiling 1 \(delta \+1\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a bare-ref exemption without a reason is refused when the config loads', () => {
  const root = makeProject({ 'src/a.js': 'const x = 1;\n' });
  try {
    fs.writeFileSync(path.join(root, 'lint', 'design-tag.config.json'), JSON.stringify({
      roots: ['src'], exclude: ['node_modules'], bareRefAllow: [{ path: 'src/a.js' }],
    }));
    const refused = run(root);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /bareRefAllow entry needs a reason/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ── the documented gaps ────────────────────────────────────────────────────────────────────── */

test('documented gaps: a label split across a concatenation is not caught', () => {
  // Recorded here so the gap is a DECISION a reviewer can see, not a surprise: a scanner cannot join
  // string fragments, so this spelling slips through. It is not a way to keep a NEW label at a site
  // the baseline covers — that site still fails.
  assert.equal(findHits('src/a.js', `const t = '${label('W', 'P')}' + '-' + '3';\n`).length, 0);
});
