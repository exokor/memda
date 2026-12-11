'use strict';

// Acceptance for tools/platform-seam-lint.js
// (the seam-ratchet contract).
//
// The lint passes on this tree with ceilings equal to the measured cells;
// A file outside the seam that gains `process.kill(-pid, 'SIGTERM')` fails it and the message
//        names that file;
// Deleting a pattern's fixture line fails it with "pattern N matches nothing in its fixture";
// plus    --write-baseline refuses to raise a recorded ceiling, and lowers one when it may.
//
// Every fixture tree is built under os.tmpdir(): the test never writes into the repository.
// The project directories come from tools/lib-repo-layout.js and the script path from
// packages/shared/repo-root.js, so no layout name is spelled here (tools/layout-literal-lint.js).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const { binScript, binDirName } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const DIRS = projectDirs(REPO_ROOT);
const LINT = binScript('platform-seam-lint.js', __dirname);
// The lint's in-process API, required through a STATIC path: tools/dynamic-require-lint.js counts a
// computed require (`require(LINT)`) as an undeclared dynamic site, so the module is loaded here once
// and `LINT` above is kept only for the spawnSync path (a spawn is not a require).
const LINT_MODULE = require('../tools/platform-seam-lint.js');
const REAL_CONFIG = path.join(REPO_ROOT, 'lint', 'platform-seam.config.json');
const REAL_FIXTURES = path.join(REPO_ROOT, 'lint', 'platform-seam-fixtures', 'patterns.txt');
const REAL_BASELINE = path.join(REPO_ROOT, 'lint', 'platform-seam.baseline.json');
const CONFIG_REL = 'lint/platform-seam.config.json';

// A repository-relative path in the ctm project, built from the layout table rather than spelled.
const ctmFile = (rel) => `${DIRS.ctm}/${rel}`;

const config = JSON.parse(fs.readFileSync(REAL_CONFIG, 'utf8'));
const AREA_NAMES = config.areas.map((area) => area.name);

function runLint(args, options = {}) {
  const result = spawnSync(process.execPath, [LINT, ...args], {
    cwd: options.cwd || REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(result.error, undefined, result.error && result.error.message);
  assert.equal(result.signal, null, `the lint was killed by ${result.signal}`);
  return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// A baseline whose every ceiling is 0: a tree with nothing counted then passes on the ceilings, so a
// test can isolate the fixture guard, and any single site is an unmistakable overrun.
function zeroBaseline() {
  const patterns = {};
  for (const pattern of config.patterns) {
    const areas = {};
    for (const area of AREA_NAMES) areas[area] = { ceiling: 0, files: {} };
    patterns[String(pattern.n)] = { name: pattern.name, areas };
  }
  return { version: 1, note: 'platform-seam-lint test baseline', patterns };
}

// A throwaway tree shaped like the real one: lint/platform-seam.config.json (the real config, whose
// projectRoot is '..' and whose real exemptions are replaced by `exemptions`), the fixture file, the
// baseline, and whatever source files the test needs. A fixture tree that copied the real exemptions
// would report them all stale, so the caller's set (default none) is the only one written.
function makeTree(t, { files = {}, baseline = zeroBaseline(), fixtures = null, exemptions = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-seam-lint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lint', 'platform-seam-fixtures'), { recursive: true });
  const treeConfig = JSON.parse(fs.readFileSync(REAL_CONFIG, 'utf8'));
  treeConfig.exemptions = exemptions;
  fs.writeFileSync(path.join(root, 'lint', 'platform-seam.config.json'), `${JSON.stringify(treeConfig, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'lint', 'platform-seam.baseline.json'), `${JSON.stringify(baseline, null, 2)}\n`);
  fs.writeFileSync(
    path.join(root, 'lint', 'platform-seam-fixtures', 'patterns.txt'),
    fixtures === null ? fs.readFileSync(REAL_FIXTURES, 'utf8') : fixtures,
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return {
    root,
    configPath: path.join(root, 'lint', 'platform-seam.config.json'),
    baselinePath: path.join(root, 'lint', 'platform-seam.baseline.json'),
  };
}

// ── ───────────────────────────────────────────────────────────────────────────────────────

test('the lint passes on this tree -- every pattern/area is at or under its ceiling', () => {
  const result = runLint(['--config', CONFIG_REL]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^ok: platform-seam-lint: \d+ site\(s\) across 20 pattern\(s\)/m);
});

test('--report prints one row per pattern with the measured and recorded counts, and exits 0', () => {
  const result = runLint(['--config', CONFIG_REL, '--report']);
  assert.equal(result.code, 0, result.stderr);
  const rows = result.stdout.split('\n').filter((line) => /^\d+\t/.test(line));
  assert.equal(rows.length, 20, 'one row per pattern');
  for (const pattern of config.patterns) {
    const row = rows.find((line) => line.startsWith(`${pattern.n}\t`));
    assert.ok(row, `pattern ${pattern.n} is reported`);
    assert.ok(row.includes(pattern.name), `pattern ${pattern.n} reports its name`);
    for (const area of AREA_NAMES) assert.ok(row.includes('\t'), `pattern ${pattern.n} carries its area cells`);
  }
  assert.match(result.stdout, /--report \d+ site\(s\) across 20 pattern\(s\) in \d+ counted file\(s\) under .+ in \d+\.\d\ds/);
});

test('the config carries the cells and the baseline records all 20 patterns in all 4 areas', () => {
  const baseline = JSON.parse(fs.readFileSync(REAL_BASELINE, 'utf8'));
  assert.equal(Object.keys(baseline.patterns).length, 20);
  for (const pattern of config.patterns) {
    const entry = baseline.patterns[String(pattern.n)];
    assert.ok(entry, `baseline records pattern ${pattern.n}`);
    assert.equal(entry.name, pattern.name);
    for (const area of AREA_NAMES) {
      assert.ok(Number.isInteger(entry.areas[area].ceiling), `pattern ${pattern.n}/${area} has an integer ceiling`);
    }
    // The cell for every pattern is recorded, so a drift is always attributable to a cell.
    assert.deepEqual(Object.keys(config.doc.counts[String(pattern.n)]).sort(), [...AREA_NAMES].sort());
  }
});

test('the seam itself is never counted, and neither are the fixtures', () => {
  const lint = LINT_MODULE;
  assert.equal(lint.isCounted('packages/shared/platform/process-tree.js', config), false);
  assert.equal(lint.isCounted('lint/platform-seam-fixtures/patterns.txt', config), false);
  assert.equal(lint.isCounted(ctmFile('lib/server.js'), config), true);
  assert.equal(lint.isCounted(ctmFile('lib/thing.test.js'), config), false);
  assert.equal(lint.isCounted(`${DIRS.ctm}/docs/note.js`, config), false);
  assert.equal(lint.areaOf(ctmFile('lib/server.js'), config.areas), 'ctm');
  assert.equal(lint.areaOf(`${DIRS['memda']}/brain.js`, config.areas), 'memda');
  assert.equal(lint.areaOf(`${DIRS['shared-storage']}/shell-semantic-core.js`, config.areas), DIRS['shared-storage']);
  assert.equal(lint.areaOf(`${binDirName(REPO_ROOT)}/windows/probe/run.js`, config.areas), 'infra');
  assert.equal(lint.areaOf('website/blog/post-views.js', config.areas), null);
});

// ── ───────────────────────────────────────────────────────────────────────────────────────

test('a new negative-pid kill outside the seam fails the lint and names the file', (t) => {
  const rel = ctmFile('lib/new-killer.js');
  const tree = makeTree(t, { files: { [rel]: "process.kill(-pid, 'SIGTERM');\n" } });
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /pattern 1 \(Group kill by negative pid\) -- ctm: 1 site\(s\), ceiling 0/);
  assert.ok(result.stderr.includes(`${rel}: 1 (baseline 0)`), result.stderr);
});

test('a new site in packages/shared/ and in infra/ is counted in the right area', (t) => {
  const sharedRel = `${DIRS['shared-storage']}/example-runtime/scratch.js`;
  const infraRel = `${binDirName(REPO_ROOT)}/helper.js`;
  const tree = makeTree(t, {
    files: {
      [sharedRel]: "const p = '/tmp/example-scratch';\n",
      [infraRel]: 'const host = process.env.HOME;\n',
    },
  });
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /pattern 2 \(\/tmp literal\) -- packages\/shared: 1 site\(s\), ceiling 0/);
  assert.ok(result.stderr.includes(`${sharedRel}: 1 (baseline 0)`), result.stderr);
  assert.match(result.stderr, /pattern 3 \(HOME read\) -- infra: 1 site\(s\), ceiling 0/);
  assert.ok(result.stderr.includes(`${infraRel}: 1 (baseline 0)`), result.stderr);
});

test('a file inside the seam is not counted, so it cannot fail the lint', (t) => {
  const tree = makeTree(t, { files: { 'packages/shared/platform/process-tree.js': "process.kill(-pid, 'SIGTERM');\n" } });
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 0, result.stderr);
});

test('a site the baseline already records does not fail, and a rise above the recorded per-file count does', (t) => {
  const rel = ctmFile('lib/modes.js');
  const baseline = zeroBaseline();
  baseline.patterns['6'].areas.ctm = { ceiling: 2, files: { [rel]: 2 } };
  const atCeiling = makeTree(t, {
    baseline,
    files: { [rel]: 'fs.writeFileSync(file, data, { mode: 0o700 });\nfs.mkdirSync(dir, { mode: 0o600 });\n' },
  });
  assert.equal(runLint(['--config', atCeiling.configPath]).code, 0);

  const above = makeTree(t, {
    baseline,
    files: { [rel]: 'fs.writeFileSync(file, data, { mode: 0o700 });\nfs.mkdirSync(dir, { mode: 0o600 });\nfs.writeFileSync(other, data, { mode: 0o700 });\n' },
  });
  const result = runLint(['--config', above.configPath]);
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /pattern 6 \(Owner-only mode literal\) -- ctm: 3 site\(s\), ceiling 2/);
  assert.ok(result.stderr.includes(`${rel}: 3 (baseline 2)`), result.stderr);
});

// ── ───────────────────────────────────────────────────────────────────────────────────────

test('a pattern whose fixture lost its only matching line fails with the exact text', (t) => {
  const lines = fs.readFileSync(REAL_FIXTURES, 'utf8').split('\n');
  const kept = [];
  let dropping = false;
  for (const raw of lines) {
    const header = /^#\s*pattern\s+(\d+)\s*$/.exec(raw.trim());
    if (header) dropping = Number(header[1]) === 7;
    if (dropping && !header) continue;
    kept.push(raw);
  }
  const tree = makeTree(t, { fixtures: kept.join('\n') });
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 1, result.stdout);
  assert.ok(
    result.stderr.split('\n').includes('pattern 7 matches nothing in its fixture'),
    `stderr carries the exact failure line, got:\n${result.stderr}`,
  );
  assert.equal(/pattern (?!7)\d+ matches nothing in its fixture/.test(result.stderr), false, 'no other pattern is reported');
});

test('an empty fixture file reports every pattern as unmatched', (t) => {
  const tree = makeTree(t, { fixtures: '# platform-seam fixtures, deliberately emptied\n' });
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 1);
  const lines = result.stderr.split('\n');
  for (const pattern of config.patterns) {
    assert.ok(lines.includes(`pattern ${pattern.n} matches nothing in its fixture`), `pattern ${pattern.n} is reported`);
  }
});

test('a missing fixture file reports every pattern as unmatched', (t) => {
  const tree = makeTree(t);
  fs.rmSync(path.join(tree.root, 'lint', 'platform-seam-fixtures', 'patterns.txt'));
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.split('\n').includes('pattern 1 matches nothing in its fixture'));
});

test('the fixture file is a positive for every pattern: each line matches its own block', () => {
  const lint = LINT_MODULE;
  const patterns = new Map(config.patterns.map((pattern) => [pattern.n, new RegExp(pattern.regex)]));
  const blocks = lint.parseFixtures(fs.readFileSync(REAL_FIXTURES, 'utf8'));
  assert.equal(blocks.size, config.patterns.length);
  for (const [n, lines] of blocks) {
    assert.ok(lines.length, `pattern ${n} has a non-empty block`);
    for (const line of lines) assert.match(line, patterns.get(n), `pattern ${n} block line ${JSON.stringify(line)}`);
  }
  assert.deepEqual(lint.fixtureFailures(REAL_FIXTURES, config.patterns), []);
});

// ── exemptions ──────────────────────────────────────────────────────────────────────────────────
//
// A pattern's regex is broad by design, so a line can match without calling the primitive. An
// exemption subtracts one (pattern, area, file, trimmed line text); it needs a reason, and an entry
// that matches nothing is an error.

test('exemptions: an exempted site is not counted, and --report shows the cell’s exempted count', (t) => {
  const rel = ctmFile('lib/status.js');
  const line = "const state = 'open';\n";
  const exemption = { pattern: 16, area: 'ctm', file: rel, line_text: "const state = 'open';", reason: 'a status literal, not open(1)' };
  const unexempt = makeTree(t, { files: { [rel]: line } });
  assert.equal(runLint(['--config', unexempt.configPath]).code, 1, 'without the exemption the site is over the zero ceiling');
  const tree = makeTree(t, { files: { [rel]: line }, exemptions: [exemption] });
  assert.equal(runLint(['--config', tree.configPath]).code, 0, 'the exempted site is not counted');
  const report = runLint(['--config', tree.configPath, '--report']);
  assert.equal(report.code, 0, report.stderr);
  const row = report.stdout.split('\n').find((l) => l.startsWith('16\t'));
  assert.ok(row && row.includes('(exempt 1)'), `the report shows the cell’s exempted count, got:\n${report.stdout}`);
});

test('exemptions: an entry without a reason is a config error (exit 2), never a silent pass', (t) => {
  const rel = ctmFile('lib/status.js');
  const tree = makeTree(t, {
    files: { [rel]: "const state = 'open';\n" },
    exemptions: [{ pattern: 16, area: 'ctm', file: rel, line_text: "const state = 'open';", reason: '   ' }],
  });
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 2, result.stdout);
  assert.match(result.stderr, /has no reason/);
});

test('exemptions: an entry that matches nothing is a stale exemption (exit 2)', (t) => {
  const tree = makeTree(t, {
    exemptions: [{ pattern: 16, area: 'ctm', file: ctmFile('lib/gone.js'), line_text: "const state = 'open';", reason: 'the site was removed' }],
  });
  const result = runLint(['--config', tree.configPath]);
  assert.equal(result.code, 2, result.stdout);
  assert.match(result.stderr, /stale exemption -- pattern 16/);
});

// ── --write-baseline ────────────────────────────────────────────────────────────────────────────

test('--write-baseline refuses to raise a recorded ceiling and leaves the baseline untouched', (t) => {
  const rel = ctmFile('lib/modes.js');
  const baseline = zeroBaseline();
  baseline.patterns['6'].areas.ctm = { ceiling: 1, files: { [rel]: 1 } };
  const tree = makeTree(t, {
    baseline,
    files: { [rel]: 'fs.writeFileSync(file, data, { mode: 0o700 });\nfs.mkdirSync(dir, { mode: 0o600 });\n' },
  });
  const before = fs.readFileSync(tree.baselinePath, 'utf8');
  const result = runLint(['--config', tree.configPath, '--write-baseline']);
  assert.equal(result.code, 2, result.stdout);
  assert.match(result.stderr, /refusing to raise a ceiling -- pattern 6 \(Owner-only mode literal\) ctm: measured 2 > recorded ceiling 1/);
  assert.equal(fs.readFileSync(tree.baselinePath, 'utf8'), before, 'the refusal writes nothing');
});

test('--write-baseline lowers a ceiling and records the per-file breakdown', (t) => {
  const rel = ctmFile('lib/modes.js');
  const baseline = zeroBaseline();
  baseline.patterns['6'].areas.ctm = { ceiling: 9, files: { [rel]: 9 } };
  const tree = makeTree(t, {
    baseline,
    files: { [rel]: 'fs.writeFileSync(file, data, { mode: 0o700 });\nfs.mkdirSync(dir, { mode: 0o600 });\n' },
  });
  const result = runLint(['--config', tree.configPath, '--write-baseline']);
  assert.equal(result.code, 0, result.stderr);
  const written = JSON.parse(fs.readFileSync(tree.baselinePath, 'utf8'));
  assert.equal(written.patterns['6'].areas.ctm.ceiling, 2);
  assert.deepEqual(written.patterns['6'].areas.ctm.files, { [rel]: 2 });
  assert.equal(written.patterns['6'].areas.memda.ceiling, 0);
});

test('--write-baseline bootstraps a missing baseline and the tree then passes', (t) => {
  const rel = ctmFile('lib/modes.js');
  const tree = makeTree(t, { files: { [rel]: 'fs.writeFileSync(file, data, { mode: 0o700 });\n' } });
  fs.rmSync(tree.baselinePath);
  assert.equal(runLint(['--config', tree.configPath]).code, 1, 'with no baseline every site is over the (zero) ceiling');
  assert.equal(runLint(['--config', tree.configPath, '--write-baseline']).code, 0);
  assert.equal(runLint(['--config', tree.configPath]).code, 0);
});

test('an unknown argument is a usage error (exit 2), never a silent pass', () => {
  const result = runLint(['--config', CONFIG_REL, '--nope']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown argument --nope/);
});

// ── redaction: no committed path spells a policy term ──────────────────────────────────────
//
// lint/ is OSS-routed, so a path written into the baseline must not carry a term the policy forbids
// (tools/privacy/public-policy.js's header: "a public tree must never carry them"), and a counted path
// can carry one -- a company-routed plugin directory is named after a term class. The lint stores
// every path through the ENGINE's own redactor, so these two tests ask the gate's own question of the
// artifact and of the scan, without naming a term here either.

const { loadPolicy } = require('../tools/privacy/policy.js');
const { redactLocation } = require('../tools/privacy/scan.js');
// The engine's ONE term source is the routing policy. This OSS tree carries no such file, so
// loadPolicy() has nothing to load and the redactor is the identity; the two tests ask the
// gate's question about the redaction wiring, which only exists in a tree that HAS the policy.
const HAS_OSS_POLICY = fs.existsSync(path.join(REPO_ROOT, binDirName(REPO_ROOT), 'export', 'routing.json'));
const NO_POLICY = HAS_OSS_POLICY ? false : 'this tree carries no tools routing policy (tools/export/routing.json)';

test('the committed baseline carries no term -- the engine’s own redaction leaves it byte-identical', { skip: NO_POLICY }, () => {
  const policy = loadPolicy({ toolsRoot: REPO_ROOT, dest: 'oss' });
  const text = fs.readFileSync(REAL_BASELINE, 'utf8');
  assert.equal(redactLocation(policy, text), text, 'a path carrying a policy term is stored under the term’s neutral id');
});

test('the scan stores every path as the policy redacts it, and the redactor is not the identity', { skip: NO_POLICY }, () => {
  const lint = LINT_MODULE;
  const redact = lint.pathRedactor(REPO_ROOT);
  const stored = new Set();
  for (const perArea of lint.scan({ root: REPO_ROOT, config }).counts.values()) {
    for (const cell of perArea.values()) for (const rel of Object.keys(cell.files)) stored.add(rel);
  }
  assert.ok(stored.size > 0, 'the scan recorded at least one site');
  for (const rel of stored) assert.equal(redact(rel), rel, `${rel} is stored as the policy spells it`);
  const counted = lint.listFiles(REPO_ROOT).filter((rel) => lint.isCounted(rel, config));
  assert.ok(counted.some((rel) => redact(rel) !== rel), 'the redactor rewrites a counted path, so the wiring is live');
});

test('a redactor handed to scan() keys the per-file breakdown', (t) => {
  const rel = ctmFile('lib/new-killer.js');
  const tree = makeTree(t, { files: { [rel]: "process.kill(-pid, 'SIGTERM');\n" } });
  const result = LINT_MODULE.scan({ root: tree.root, config, redact: (file) => `net:${file}` });
  assert.deepEqual(Object.keys(result.counts.get(1).get('ctm').files), [`net:${rel}`]);
});

test('a tree with no tools policy spells every path (a fixture tree, or an exported destination)', (t) => {
  const tree = makeTree(t);
  const rel = ctmFile('lib/plain-name.js');
  assert.equal(LINT_MODULE.pathRedactor(tree.root)(rel), rel);
});
