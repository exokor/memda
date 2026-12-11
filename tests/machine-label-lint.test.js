'use strict';

// tools/machine-label-lint.js: the machine-label gate (the
// design rule). Proves the three rules on fixture sources, the `/* machine-id-ok: <reason> */` line
// exemption (and that it is line-scoped and reason-scoped), the helper-file exemption, the ratchet
// arithmetic (a new file and a raised count both fail, a lowered count is only stale), and — through
// the REAL bin on a temp project — that a violation is reported as `file:line` + rule and that
// `--write-baseline` refuses to raise an existing count.
//
// Fixture sources only; the one real-tree assertion re-reads the repo's own config and baseline.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { findViolations, scanTree, check, countsOf, readBaseline, writeBaseline, loadConfig } = require('../tools/machine-label-lint');

const BIN = binScript('machine-label-lint.js', __dirname);
const REPO_ROOT = path.resolve(__dirname, '..');

function config(overrides = {}) {
  return {
    roots: ['src'],
    exclude: ['node_modules'],
    helpers: ['src/machine-owner-label.js'],
    ownerText: ['src/owner.js'],
    ...overrides,
  };
}

/** Violations of one fixture source, as `RULE:line`. */
function rules(text, rel, overrides) {
  return findViolations(text, { rel, config: config(overrides) }).map((v) => `${v.rule}:${v.line}`);
}

/* ── ───────────────────────────────────────────────────────────────────────────────────── */

test('a name||id chain is a violation; a name||word chain is not', () => {
  assert.deepEqual(rules('const name = row.displayName || row.instanceId;\n', 'src/a.js'), ['R-1:1']);
  assert.deepEqual(rules('const name = row.displayName ?? row.instanceId;\n', 'src/a.js'), ['R-1:1']);
  assert.deepEqual(rules('const name = row.machine_name || row.machine_id;\n', 'src/a.js'), ['R-1:1']);
  assert.deepEqual(rules('const name = a.baseDisplayName || b.instanceId || "none";\n', 'src/a.js'), ['R-1:1']);
  assert.deepEqual(rules('const name = (a.displayName || a.instanceId);\n', 'src/a.js'), ['R-1:1']);
  assert.deepEqual(rules('const name = row.displayName || "unknown";\n', 'src/a.js'), []);
  assert.deepEqual(rules('const name = row.instanceId || row.displayName;\n', 'src/a.js'), [],
    'id-first is not the name-fallback shape');
  assert.deepEqual(rules('const n = opts.max || 3;\n', 'src/a.js'), []);
});

test('the reported line is the operator line and the snippet is the source line', () => {
  const found = findViolations('\n\nconst name = row.displayName || row.instanceId;\n', { rel: 'src/a.js', config: config() });
  assert.equal(found.length, 1);
  assert.equal(found[0].line, 3);
  assert.equal(found[0].rule, 'R-1');
  assert.match(found[0].text, /row\.displayName \|\| row\.instanceId/);
});

test('a comment or a plain string mention is not a site (masked source)', () => {
  assert.deepEqual(rules('// row.displayName || row.instanceId\n', 'src/a.js'), []);
  assert.deepEqual(rules('const s = "row.displayName || row.instanceId";\n', 'src/a.js'), []);
  assert.deepEqual(rules('/*\n * row.displayName || row.instanceId\n */\n', 'src/a.js'), []);
});

/* ── ───────────────────────────────────────────────────────────────────────────────────── */

test('os.hostname() as a display name is a violation; a bare hostname read is not', () => {
  assert.deepEqual(rules('const row = { displayName: os.hostname() };\n', 'src/a.js'), ['R-2:1']);
  assert.deepEqual(rules('row.machineName = os.hostname();\n', 'src/a.js'), ['R-2:1']);
  assert.deepEqual(rules('const name = os.hostname();\n', 'src/a.js'), ['R-2:1']);
  assert.deepEqual(rules('const name = x.displayName || os.hostname();\n', 'src/a.js'), ['R-2:1']);
  assert.deepEqual(rules('const host = os.hostname();\n', 'src/a.js'), []);
  assert.deepEqual(rules('const url = `http://${os.hostname()}:3456`;\n', 'src/a.js'), []);
});

/* ── ───────────────────────────────────────────────────────────────────────────────────── */

test('an id interpolated into owner text is a violation; the same code outside owner text is not', () => {
  assert.deepEqual(rules('render(`on ${machine.instanceId}`);\n', 'src/owner.js'), ['R-3:1']);
  assert.deepEqual(rules('render("box " + row.machineId);\n', 'src/owner.js'), ['R-3:1']);
  assert.deepEqual(rules('render(row.machine_id + " seen");\n', 'src/owner.js'), ['R-3:1']);
  // The SAME source in a file that is not owner-facing carries the id on purpose.
  assert.deepEqual(rules('render(`on ${machine.instanceId}`);\n', 'src/internal.js'), []);
  // A non-id interpolation is not a site even in owner text.
  assert.deepEqual(rules('render(`on ${machine.displayName}`);\n', 'src/owner.js'), []);
  // A commented-out example stays silent.
  assert.deepEqual(rules('// render(`on ${machine.instanceId}`);\n', 'src/owner.js'), []);
});

/* ── exemptions ────────────────────────────────────────────────────────────────────────────── */

test('/* machine-id-ok: <reason> */ exempts exactly the line it sits on', () => {
  assert.deepEqual(rules('const name = row.displayName || row.instanceId; /* machine-id-ok: log line */\n', 'src/a.js'), []);
  // Line-scoped: the comment on line 1 does not exempt the violation on line 2.
  assert.deepEqual(rules('/* machine-id-ok: the next line is a log */\nconst name = row.displayName || row.instanceId;\n', 'src/a.js'), ['R-1:2']);
  // Reason-scoped: the bare marker with no reason is not an exemption; any reason is.
  assert.deepEqual(rules('const name = row.displayName || row.instanceId; /* machine-id-ok: */\n', 'src/a.js'), ['R-1:1']);
  assert.deepEqual(rules('const name = row.displayName || row.instanceId; /* machine-id-ok:done */\n', 'src/a.js'), []);
});

test('the helper files that ARE the policy are exempt by name', () => {
  assert.deepEqual(rules('const name = row.displayName || row.instanceId;\n', 'src/machine-owner-label.js'), []);
});

/* ── the ratchet ───────────────────────────────────────────────────────────────────────────── */

test('the baseline cannot rise — a new file and a raised count both fail', () => {
  const files = new Map([['src/a.js', [{ rule: 'R-1', line: 1, text: 'x' }]], ['src/b.js', [{ rule: 'R-1', line: 1, text: 'x' }]]]);
  const baseline = { version: 1, files: { 'src/a.js': 1 } };
  const { failures, stale } = check({ counts: countsOf(files), files, baseline });
  assert.equal(stale.length, 0);
  assert.equal(failures.length, 1, 'only the un-baselined file fails');
  assert.match(failures[0], /^src\/b\.js: 1 machine-label violation/);
  assert.match(failures[0], /R-1@1/, 'the failure names the rule and line');

  const raised = check({
    counts: { 'src/a.js': 3 },
    files: new Map([['src/a.js', [{ rule: 'R-1', line: 1, text: 'x' }, { rule: 'R-1', line: 2, text: 'x' }, { rule: 'R-3', line: 3, text: 'x' }]]]),
    baseline,
  });
  assert.equal(raised.failures.length, 1);
  assert.match(raised.failures[0], /3 machine-label violation\(s\) exceeds baseline ceiling 1 \(delta \+2\)/);
});

test('a fixed site is reported as "baseline can be lowered", never as a failure', () => {
  const files = new Map([['src/a.js', [{ rule: 'R-1', line: 1, text: 'x' }]]]);
  const { failures, stale } = check({ counts: countsOf(files), files, baseline: { version: 1, files: { 'src/a.js': 4, 'src/gone.js': 2 } } });
  assert.deepEqual(failures, []);
  assert.deepEqual(stale, ['src/a.js 4→1', 'src/gone.js 2→0']);
});

test('--write-baseline refuses to raise a count, and --allow-grow is the escape hatch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-label-baseline-'));
  const baselinePath = path.join(dir, 'machine-label-baseline.json');
  fs.writeFileSync(baselinePath, JSON.stringify({ version: 1, files: { 'src/a.js': 1 } }));
  const files = new Map([['src/a.js', [{ rule: 'R-1', line: 1, text: 'x' }, { rule: 'R-2', line: 2, text: 'x' }]]]);
  const counts = countsOf(files);
  const baseline = readBaseline(baselinePath);
  assert.throws(
    () => writeBaseline({ counts, files, baseline, baselinePath, allowGrow: false }),
    /counts may not rise/,
  );
  assert.equal(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).files['src/a.js'], 1, 'the file is left untouched');
  const next = writeBaseline({ counts, files, baseline, baselinePath, allowGrow: true });
  assert.deepEqual(next, { 'src/a.js': 2 });
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ── the CLI, through the real bin on a temp project ────────────────────────────────────────── */

function makeProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-label-lint-'));
  fs.mkdirSync(path.join(root, 'lint'));
  fs.writeFileSync(path.join(root, 'lint', 'machine-label.config.json'), JSON.stringify({
    roots: ['src'], exclude: ['node_modules'], baselinePath: 'machine-label-baseline.json',
    helpers: ['src/machine-owner-label.js'], ownerText: ['src/owner.js'],
  }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function run(root, ...extra) {
  return spawnSync(process.execPath, [BIN, '--config', path.join(root, 'lint', 'machine-label.config.json'), ...extra], {
    encoding: 'utf8', cwd: REPO_ROOT,
  });
}

test('the bin exits 1 naming file:line and rule on a violation, then 0 with a written baseline', () => {
  const root = makeProject({ 'src/a.js': 'const name = row.displayName || row.instanceId;\n' });
  try {
    const failed = run(root);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /src\/a\.js: 1 machine-label violation/);
    assert.match(failed.stderr, /R-1@1/);

    const written = run(root, '--write-baseline');
    assert.equal(written.status, 0, written.stderr);
    assert.equal(run(root).status, 0, 'the tree now passes against its own baseline');

    // Through the CLI: one more site in the SAME file fails even with the baseline in place.
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const name = row.displayName || row.instanceId;\nconst other = row.machineName ?? row.machineId;\n');
    const grown = run(root);
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /exceeds baseline ceiling 1 \(delta \+1\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the real tree passes against lint/machine-label-baseline.json', () => {
  const ctx = loadConfig(['--config', path.join(REPO_ROOT, 'lint', 'machine-label.config.json')]);
  const { files } = scanTree(ctx);
  const baseline = readBaseline(ctx.baselinePath);
  const { failures } = check({ counts: countsOf(files), files, baseline });
  assert.deepEqual(failures, [], `un-baselined or grown machine-label violations:\n${failures.join('\n')}`);
  assert.ok(Object.keys(baseline.files).length > 0, 'the baseline is generated, not empty');
});

/* ── the documented limitation ─────────────────────────────────────────────────────────────── */

test('a computed property name is not caught (documented evasion: a lint cannot see through a call)', () => {
  // Two shapes the scan knowingly does not catch. They are recorded here so the gap is a DECISION a
  // reviewer can see, not a surprise: the first is a computed member access, the second hides the id
  // behind a helper call. The burn-down removes the real sites; neither shape is a way to add a NEW
  // name||id fallback at a site the census lists.
  assert.deepEqual(rules("const name = row['display' + 'Name'] || row.instanceId;\n", 'src/a.js'), []);
  assert.deepEqual(rules('const name = labelFor(row) || idOf(row);\n', 'src/a.js'), []);
});
