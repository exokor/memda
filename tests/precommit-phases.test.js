'use strict';

// tests/precommit-phases.test.js — the parity + selection contract for tools/lib-precommit-phases.js.
//
// The module ports the repo-root G0 LINT phases tools/test-gate.sh registers onto the fast pre-commit.
// The load-bearing test is PREDICATE PARITY: for every ported phase, the module's pattern SOURCE
// must equal the gate's own `grep -qE` pattern (read as text, layout variables substituted). A gate
// predicate that changes therefore fails here until the module follows -- the module cannot silently
// drift from the gate it is ported from.
//
// Fixture change lists only: no real commit data. Layout tokens come from the module itself, so this
// test spells no directory name (tools/layout-literal-lint.js keeps it that way).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const phases = require('../tools/lib-precommit-phases.js');
const fast = require('../tools/fast-precommit.js');
const { binDirName } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const GATE_SH = path.join(REPO_ROOT, binDirName(__dirname), 'test-gate.sh');
const LAYOUT = phases.layoutFor(REPO_ROOT);

// phase name -> the gate's grep pattern SOURCE (null when the phase is registered without a
// change-class predicate). The registration line is `G0_ARGS+=("<name>" ...)`; its predicate is the
// `grep -qE "..."` on the line immediately above it.
function gatePatterns() {
  const lines = fs.readFileSync(GATE_SH, 'utf8').split('\n');
  const found = new Map();
  lines.forEach((line, index) => {
    const registration = line.match(/G0_ARGS\+=\("([a-z0-9-]+)"/);
    if (!registration) return;
    const name = registration[1];
    if (found.has(name)) return; // first registration wins (oss-isolation-lint is registered twice)
    const previous = lines[index - 1] || '';
    const grep = previous.match(/grep -qE (?:"([^"]*)"|'([^']*)')/);
    found.set(name, grep === null ? null : (grep[1] !== undefined ? grep[1] : grep[2]));
  });
  return found;
}

// Substitute the gate's layout variables with this tree's values, then unescape the bash `\$` (a
// literal `$` inside a double-quoted pattern) back to `$`, so the result is comparable to a JS
// pattern SOURCE.
function substitute(patternSource, layout) {
  return patternSource
    .split('${GATE_CTM_DIR}').join(layout.ctm)
    .split('${GATE_AGENT_DIR}').join(layout.agent)
    .split('${GATE_SHARED_DIR}').join(layout.shared)
    .split('${GATE_INSTALLER_DIR}').join(layout.installer)
    .split('${BIN_DIR_NAME}').join(layout.bin)
    .split('\\$').join('$');
}

function gateVariable(name) {
  const match = fs.readFileSync(GATE_SH, 'utf8').match(new RegExp(`^${name}="([^"]*)"`, 'm'));
  return match === null ? null : match[1];
}

function obligedNames(changedFiles) {
  return phases.obligedLintPhases(changedFiles, { root: REPO_ROOT }).map((row) => row.name);
}

// ── predicate parity ────────────────────────────────────────────────────────────────────────────

test('the gate layout table agrees with this tree layout', () => {
  assert.strictEqual(gateVariable('GATE_CTM_DIR'), LAYOUT.ctm);
  assert.strictEqual(gateVariable('GATE_AGENT_DIR'), LAYOUT.agent);
  assert.strictEqual(gateVariable('GATE_SHARED_DIR'), LAYOUT.shared);
  assert.strictEqual(gateVariable('GATE_INSTALLER_DIR'), LAYOUT.installer);
  // The gate derives its bin directory NAME from its own location (tools/test-gate.sh:60); the module
  // derives it from packages/shared/repo-root.js. Both must answer this tree's bin directory.
  assert.strictEqual(LAYOUT.bin, binDirName(__dirname));
});

// A phase whose script this tree does not carry is one its gate legitimately does not register: the
// OSS export prunes a phase whose script routes owner-only (parity/** is not carried), so its gate has
// no parity-catalogue-lint. Used to SKIP such a row, never to hide a registration the tools tree
// genuinely lost -- a missing registration whose script IS present still fails every assertion below.
function phaseScriptAbsent(row) {
  return row.requires(REPO_ROOT, LAYOUT).every((script) => !fs.existsSync(script));
}

test('every ported phase predicate matches tools/test-gate.sh', async (t) => {
  const patterns = gatePatterns();
  for (const row of phases.GATE_LINT_PHASES) {
    await t.test(row.name, (st) => {
      const raw = patterns.get(row.name);
      if (raw === undefined && phaseScriptAbsent(row)) {
        return st.skip(`${row.name}: this tree's gate (${path.relative(REPO_ROOT, GATE_SH)}) does not register it — its script is not carried here`);
      }
      assert.notStrictEqual(raw, undefined, `${row.name}: no G0_ARGS registration found in ${path.relative(REPO_ROOT, GATE_SH)}`);
      if (row.predicate === null) {
        assert.strictEqual(raw, null, `${row.name}: the gate has a grep predicate the module dropped`);
      } else {
        assert.notStrictEqual(raw, null, `${row.name}: the module has a predicate the gate does not`);
        assert.strictEqual(substitute(raw, LAYOUT), row.predicate(LAYOUT), `${row.name}: predicate source drifted from ${path.relative(REPO_ROOT, GATE_SH)}`);
      }
    });
  }
});

// ── selection fixtures (made-up change lists) ───────────────────────────────────────────────────

test('a memda source change obliges model-facts-lint and model-roles-lint', () => {
  const names = obligedNames([`${LAYOUT.agent}lib/model-roles.js`]);
  assert.ok(names.includes('model-facts-lint'), names.join(','));
  assert.ok(names.includes('model-roles-lint'), names.join(','));
});

test('a docs-only change obliges doc-lint', () => {
  const names = obligedNames([`${LAYOUT.ctm}docs/notes.md`]);
  assert.ok(names.includes('doc-lint'), names.join(','));
});

test('a change under parity/ obliges parity-catalogue-lint', (t) => {
  const row = phases.GATE_LINT_PHASES.find((entry) => entry.name === 'parity-catalogue-lint');
  // parity/ is tools-only: the OSS export carries no parity/cli.js, so this tree's gate has no
  // parity-catalogue-lint phase and no parity/ change can oblige it. Skip ONLY when the script is
  // genuinely absent from this tree -- in tools parity/cli.js is present and the assertion runs.
  if (phaseScriptAbsent(row)) {
    return t.skip(`parity-catalogue-lint: this tree (${path.relative(REPO_ROOT, GATE_SH)}) does not carry parity/cli.js`);
  }
  const names = obligedNames(['parity/designed-changes.json']);
  assert.ok(names.includes('parity-catalogue-lint'), names.join(','));
});

test('an empty change list obliges only the always-on phases', () => {
  const alwaysOn = phases.GATE_LINT_PHASES.filter((row) => row.matches([], LAYOUT));
  const expected = alwaysOn
    .filter((row) => row.requires(REPO_ROOT, LAYOUT).every((script) => fs.existsSync(script)))
    .map((row) => row.name);
  assert.deepStrictEqual(obligedNames([]), expected);
  // No predicate-bearing phase may fire on an empty list.
  for (const row of phases.GATE_LINT_PHASES) {
    if (row.predicate !== null) assert.ok(!expected.includes(row.name), `${row.name} fired on an empty list`);
  }
});

test('a missing script is a skip, not a failure', () => {
  // bin/split-section.js is absent in this tree, so split-check must not be obliged even for a
  // change its predicate matches -- the same `[ -f ... ]` guard the gate applies.
  const splitRow = phases.GATE_LINT_PHASES.find((row) => row.name === 'split-check');
  const script = splitRow.requires(REPO_ROOT, LAYOUT)[0];
  const names = obligedNames([`${LAYOUT.agent}lib/model-roles.js`]);
  assert.strictEqual(splitRow.predicate(LAYOUT) && new RegExp(splitRow.predicate(LAYOUT)).test(`${LAYOUT.agent}lib/model-roles.js`), true);
  if (!fs.existsSync(script)) assert.ok(!names.includes('split-check'), 'split-check ran with no script');
  else assert.ok(names.includes('split-check'), 'split-check was skipped though its script exists');
});

// ── shape contracts ─────────────────────────────────────────────────────────────────────────────

test('no ported phase name overlaps CHECK_PHASES (the hook runs each once)', () => {
  const fastNames = new Set(fast.precommitPhases());
  for (const row of phases.GATE_LINT_PHASES) {
    assert.ok(!fastNames.has(row.name), `${row.name} is already a fast-precommit CHECK_PHASES entry`);
  }
});

test('buildLintPhaseChecks returns { name, cwd, argv } rows the runner can spawn', () => {
  const checks = phases.buildLintPhaseChecks({ root: REPO_ROOT, changedFiles: [`${LAYOUT.ctm}lib/server.js`] });
  assert.ok(checks.length > 0);
  for (const check of checks) {
    assert.deepStrictEqual(Object.keys(check).sort(), ['argv', 'cwd', 'name']);
    assert.strictEqual(typeof check.name, 'string');
    assert.strictEqual(check.cwd, REPO_ROOT);
    assert.ok(Array.isArray(check.argv) && check.argv.length >= 2, `${check.name}: argv too short`);
    assert.strictEqual(typeof check.argv[0], 'string');
  }
});

// ── the FAIL path (a missing oss-isolation ledger is never a skip) ─────────────────────────

test('oss-isolation-lint builds a FAILING command when the ledger is missing', (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'precommit-phases-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, binDirName(__dirname)));
  fs.writeFileSync(path.join(fixture, binDirName(__dirname), 'export.js'), '// fixture\n');

  const rows = phases.obligedLintPhases([], { root: fixture });
  const row = rows.find((entry) => entry.name === 'oss-isolation-lint');
  assert.ok(row, 'oss-isolation-lint should be obliged whenever the tooling exists');
  const argv = row.argv(fixture, { ...phases.layoutFor(fixture), root: fixture }, process.execPath);
  assert.strictEqual(argv[1], '-e'); // the FAILING node -e, not the ratchet command
  assert.match(argv[2], /is missing/);
});

test('an unreadable delta (null) obliges every row whose script exists, never none', () => {
  const root = path.resolve(__dirname, '..');
  const all = phases.obligedLintPhases(null, { root }).map((row) => row.name);
  const none = phases.obligedLintPhases([], { root }).map((row) => row.name);
  assert.ok(all.length >= none.length);
  for (const name of none) assert.ok(all.includes(name));
  assert.ok(all.includes('model-facts-lint'));
});

test('doc-lint is the gate\'s two-command chain as two checks under one name, with no shell', () => {
  const root = path.resolve(__dirname, '..');
  const checks = phases.buildLintPhaseChecks({ root, changedFiles: null }).filter((check) => check.name === 'doc-lint');
  assert.equal(checks.length, 2);
  for (const check of checks) assert.equal(check.argv[0], process.execPath);
  assert.ok(checks[1].argv.includes('--check'));
});

// ── the differential host: a phase red on base must not block the commit ─────────────────────────
//
// With a `--base`, every obliged phase step runs through tools/lint-parallel.js with its own generated
// one-entry config, so a phase the base already reds is cleared by the ONE existing differential
// (tools/lint-parallel.js#applyDifferential) instead of a second copy of the violation-line comparison.
// The entry's tokens must be spelled RELATIVE to the check's cwd: lint-parallel re-runs the same argv
// with the cwd moved to a worktree of `--base`, so an absolute token into the snapshot would make the
// base run re-read the snapshot and clear every head FAIL (a silent fail-open).

const BASE_SHA = 'a'.repeat(40);

test('relativeToCwd respells a token inside the cwd and leaves every other token alone', () => {
  assert.equal(phases.relativeToCwd('/a/b/c/file.js', '/a/b'), 'c/file.js');
  assert.equal(phases.relativeToCwd('/a/b', '/a/b'), '.');
  assert.equal(phases.relativeToCwd('/x/y/lint.js', '/a/b'), '/x/y/lint.js'); // outside the cwd: unchanged
  assert.equal(phases.relativeToCwd('lint/file.json', '/a/b'), 'lint/file.json');
  assert.equal(phases.relativeToCwd('-e', '/a/b'), '-e');
  assert.equal(phases.relativeToCwd(process.execPath, '/a/b'), process.execPath); // node itself: outside
});

test('with a base, every obliged phase step runs through lint-parallel --base under its own name', (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'precommit-phases-host-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  // A change list that obliges both single-step phases (model-facts-lint) and doc-lint's two steps.
  const changed = [`${LAYOUT.ctm}lib/server.js`, `${LAYOUT.ctm}docs/notes.md`];
  const plain = phases.buildLintPhaseChecks({ root: REPO_ROOT, changedFiles: changed });
  // The table's own base-aware spelling, unhosted: the reference the hosted entry's command must be.
  const table = phases.buildLintPhaseChecks({ root: REPO_ROOT, changedFiles: changed, base: BASE_SHA });
  const hosted = phases.buildLintPhaseChecks({ root: REPO_ROOT, changedFiles: changed, node: process.execPath, base: BASE_SHA, configDir });

  // Same names, same order, same cwds: the selection record's checkPhases is unchanged by hosting.
  assert.deepEqual(hosted.map((check) => check.name), plain.map((check) => check.name));
  assert.ok(hosted.length > 0);
  assert.equal(hosted.filter((check) => check.name === 'doc-lint').length, 2, 'doc-lint stays two checks');
  assert.equal(hosted.filter((check) => check.name === 'model-facts-lint').length, 1);

  hosted.forEach((check, index) => {
    assert.strictEqual(check.cwd, plain[index].cwd, `${check.name}: cwd drifted`);
    assert.strictEqual(check.argv[0], process.execPath);
    assert.strictEqual(check.argv[1], path.join(REPO_ROOT, LAYOUT.bin, 'lint-parallel.js'), `${check.name}: not lint-parallel`);
    assert.deepEqual(check.argv.slice(-2), ['--base', BASE_SHA], `${check.name}: no --base`);
    const config = check.argv[check.argv.indexOf('--config') + 1];
    assert.strictEqual(config, path.join(configDir, `${String(index).padStart(2, '0')}-${check.name}.json`));
    // The generated entry is the phase's own command, every in-tree path respelled relative to the
    // check's cwd -- which is what makes the differential's base run read the BASE tree.
    const written = JSON.parse(fs.readFileSync(config, 'utf8'));
    assert.equal(written.scripts.length, 1);
    assert.deepEqual(written.scripts[0], table[index].argv.map((token) => phases.relativeToCwd(token, check.cwd)));
    // Every generated config opts the differential into the column-0 reader, so a phase whose lint
    // prints `<path>:<line>: <message>` (tools/lint-model-facts.js, ...) is compared instead of blocking
    // on a base red it cannot see.
    assert.equal(written.violationFormat, 'path-line', `${check.name}: config must opt into the path-line reader`);
    // No token may spell a path INSIDE the tree absolutely: that spelling is exactly what would make
    // the differential's base run re-read the head snapshot. The node binary (outside the tree) stays
    // absolute, and is the same install from both trees.
    for (const token of written.scripts[0]) {
      assert.ok(!token.startsWith(`${check.cwd}${path.sep}`), `${check.name}: in-tree token ${token} must be relative`);
    }
    assert.deepEqual(written.scripts[0].slice(0, 2), [process.execPath, table[index].argv[1].replace(`${check.cwd}${path.sep}`, '')]);
  });
});

test('without a base (or without a config dir) each phase keeps the table\'s own command', () => {
  const changed = [`${LAYOUT.ctm}lib/server.js`];
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'precommit-phases-nobase-'));
  try {
    // No base at all: today's argv, and no config is generated.
    const noBase = phases.buildLintPhaseChecks({ root: REPO_ROOT, changedFiles: changed });
    assert.deepEqual(phases.buildLintPhaseChecks({ root: REPO_ROOT, changedFiles: changed, configDir }), noBase);
    assert.deepEqual(fs.readdirSync(configDir), [], 'no base: no config is generated');
    // A base without a config dir: the table's own base-aware argv (privacy's --changed-from), never a
    // hosted one -- hosting is the config dir's decision, not the base's.
    const withBase = phases.buildLintPhaseChecks({ root: REPO_ROOT, changedFiles: changed, base: BASE_SHA });
    assert.deepEqual(withBase.map((check) => check.name), noBase.map((check) => check.name));
    for (const check of withBase) assert.notStrictEqual(check.argv[1], path.join(REPO_ROOT, LAYOUT.bin, 'lint-parallel.js'));
    assert.ok(withBase.find((check) => check.name === 'privacy').argv.includes('--changed-from'), 'the base stays visible to the phase itself');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('the missing-ledger refusal is never hosted (its bytes do not depend on the tree)', (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'precommit-phases-s19-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'precommit-phases-s19-cfg-'));
  t.after(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(fixture, binDirName(__dirname)));
  fs.writeFileSync(path.join(fixture, binDirName(__dirname), 'export.js'), '// fixture\n');

  const hosted = phases.buildLintPhaseChecks({ root: fixture, changedFiles: [], base: BASE_SHA, configDir });
  const check = hosted.find((entry) => entry.name === 'oss-isolation-lint');
  assert.ok(check, 'oss-isolation-lint should be obliged');
  assert.strictEqual(check.argv[1], '-e', 'the FAILING node -e runs unhosted, exactly as the table spells it');
  assert.match(check.argv[2], /is missing/);
  assert.deepEqual(fs.readdirSync(configDir), [], 'no config for a command that reads no tree');
});

// The G0 change-class guards run under `set -uo pipefail`. bash's printf builtin writes once per
// argument, so `printf ... | grep -qE` loses a race: grep -q exits on its first match, printf takes
// SIGPIPE (141) and pipefail reads the predicate as FALSE -- this randomly dropped model-facts-lint
// from G0. These guards feed grep from a process substitution.
test('G0 change-class guards feed grep -qE from a process substitution, never a pipe (SIGPIPE race)', (t) => {
  const lines = fs.readFileSync(GATE_SH, 'utf8').split('\n');
  for (const phase of ['model-facts-lint', 'shared-copy-parity-lint', 'model-roles-lint', 'parity-catalogue-lint']) {
    const at = lines.findIndex((line) => line.includes(`G0_ARGS+=("${phase}"`));
    if (at < 0) {
      // A phase whose script the export prunes (parity/** is owner-only) has no G0 guard here;
      // skip it, exactly as the parity test above does, never hide a registration the tree lost.
      const row = phases.GATE_LINT_PHASES.find((entry) => entry.name === phase);
      assert.ok(row && phaseScriptAbsent(row), `${phase}: unregistered without its script being absent here`);
      t.diagnostic(`${phase}: not registered — its script is not carried here`);
      continue;
    }
    const guard = lines[at - 1];
    assert.match(guard, /grep -qE .* < <\(printf '%s\\n' "\$\{CHANGE_FILES\[@\]-\}"\); then$/, `${phase}: ${guard}`);
    assert.doesNotMatch(guard, /[^|]\|\s*grep -q/, `${phase}: ${guard}`);
  }
});

test('the process-substitution predicate never misses a first-entry match under pipefail', () => {
  const { spawnSync } = require('node:child_process');
  const script = [
    'set -uo pipefail',
    'CHANGE_FILES=("proj-a/lib/target.js")',
    'for i in $(seq 1 300); do CHANGE_FILES+=("filler-$i"); done',
    'miss=0',
    'for i in $(seq 1 1000); do',
    '  grep -qE "^proj-a/lib/" < <(printf \'%s\\n\' "${CHANGE_FILES[@]-}") || miss=$((miss+1))',
    'done',
    'echo "$miss"',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout.trim(), '0', 'a first-entry match must never read as a miss');
});
