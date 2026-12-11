'use strict';
// @test-inputs: ../tools/test-gate.sh

// "gate-full-superset": the SUPERSET INVARIANT.
//
// The incident: eight checks were registered only in `--commit` mode, so no nightly could ever
// report them, and main stayed red on phases the nightly session never saw. The fix is
// not "list the lints in tools/nightly-gate.sh" -- that is the divergence that caused it -- it is
// that a phase whose guard reads commit-only state must ALSO be reachable under `--full`
// (MODE_FULL) or judge a `--full` range (FULL_RANGE_BASE). This file is what keeps it that way.
//
// It is a STATIC read of tools/test-gate.sh, deliberately: it fails the moment such a phase is
// added, naming the phase and its guard line, before any nightly has to be run to find out.
//
// Two assertions:
// 1. every `G[0-4]_ARGS+=("<name>"` whose nearest preceding `if ` guard reads commit-only state
// must either name MODE_FULL/FULL_RANGE_BASE or be declared in FULL_MODE_EXEMPT;
// 2. the eight names are pinned explicitly, so the known set cannot regress even if the
// heuristic above misses a new shape (a guard that spans more lines than the scan reads is a
// false NEGATIVE for rule 1; rule 2 is what catches that).
//
// The meta-check, run by hand: `GATE_FULL_SUPERSET_GATE=<path>` points the
// read at a scratch copy of tools/test-gate.sh with one MODE_FULL arm removed, which is how the
// proof that this test CAN fail is produced.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { binScript } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
// The gate under test: the real one by default, a scratch copy when the caller names one.
const GATE_PATH = process.env.GATE_FULL_SUPERSET_GATE
  ? path.resolve(process.env.GATE_FULL_SUPERSET_GATE)
  : binScript('test-gate.sh', __dirname);

const GATE_SOURCE = fs.readFileSync(GATE_PATH, 'utf8');
const GATE_LINES = GATE_SOURCE.split('\n');
const GATE_LABEL = path.relative(REPO_ROOT, GATE_PATH) || GATE_PATH;

// A phase registration: the ONE shape every phase in tools/test-gate.sh is added through.
const REGISTRATION = /G[0-4]_ARGS\+=\("([^"]+)"/;
// The variables named as commit-only state: they are non-empty / non-zero only in --commit
// (CHANGE_FILES is filled from the plan, CHANGE_LIST is its file, EXPORT_LAYOUT_SELECTED is the
// commit lane's own selection probe, MODE_STAGED_SNAPSHOT is the commit lane's snapshot).
const COMMIT_ONLY_TOKENS = ['MODE_COMMIT', 'CHANGE_FILES', 'CHANGE_LIST', 'EXPORT_LAYOUT_SELECTED', 'MODE_STAGED_SNAPSHOT'];
// ...EXCEPT a guard that names the NON-commit arm explicitly. `[ "$MODE_COMMIT" -eq 0 ] || ...`
// runs in --full/--fast by construction, which is exactly the `split-check` / `oss-lint` shape
// (both are DEAD guards today -- bin/split-section.js and lint/lint-chain.json are
// not in this repo -- and they are out of scope here). Reading `-eq 0` as "commit-only" would
// report two phases that already run under --full, which is a false positive, not a finding.
const NON_COMMIT_ARM = /MODE_COMMIT"\s+-eq\s+0\b/;
// The two ways a guard proves the phase is reachable under --full: the full mode
// itself, or a resolved range base. `[ "$MODE_FULL" -ne 1 ]` deliberately does NOT count -- that
// arm runs when --full is OFF, so reading the bare variable name would call a `--full`-blind guard
// full-aware (it is the second arm, `[ -n "$FULL_RANGE_BASE" ]`, that earns parity-ev1-core-alone
// its place under --full).
const FULL_AWARE = /FULL_RANGE_BASE|MODE_FULL"\s+-eq\s+1/;

const S1_PHASES = [
  'model-facts-lint',
  'model-roles-lint',
  'shared-copy-parity-lint',
  'parity-catalogue-lint',
  'derived-fresh',
  'privacy',
  'export-layout',
  'parity-ev1-core-alone',
];

// The phases whose command runs a script routing.json binds to an OWNER-ONLY destination. The OSS
// export drops exactly those phases from its gate script (the export gate-phases module: a phase
// whose script the export does not carry would die MODULE_NOT_FOUND), so in a tree that does not carry
// the phase's own script an unregistered phase is that documented drop, not a lost --full arm. In the
// tools tree every one of these scripts exists, so the check below is unchanged there.
const OWNER_ONLY_PHASE_SCRIPTS = {
  'parity-catalogue-lint': () => path.join(REPO_ROOT, 'parity', 'cli.js'),
  'export-layout': () => binScript(path.join('export', 'export-layout-tests.js'), __dirname),
  'parity-ev1-core-alone': () => path.join(REPO_ROOT, 'parity', 'gate', 'ev1-core-alone.js'),
};

function droppedByExport(name) {
  const script = OWNER_ONLY_PHASE_SCRIPTS[name];
  return Boolean(script) && !fs.existsSync(script());
}

function mentionsPhase(text, name) {
  const needle = `phase_selected ${name}`;
  let from = text.indexOf(needle);
  while (from !== -1) {
    const next = text[from + needle.length];
    if (next === undefined || !/[\w-]/.test(next)) return true;
    from = text.indexOf(needle, from + needle.length);
  }
  return false;
}

// gateFor(name, index) -> the ONE line that decides whether this registration runs:
// * the nearest `if ... phase_selected <name>` line above it, when the phase has one -- that line
// IS the predicate the phase list is built from (privacy, export-layout and parity-ev1-core-alone
// register this way, and their block also carries setup one-liners between gate and registration);
// * otherwise the nearest preceding `if` line -- the shape of the whole registration block, which is
// how the four whole-tree lints and derived-fresh are gated.
// A phase is reachable under --full when its gate names MODE_FULL/FULL_RANGE_BASE.
//
// An earlier revision computed the true enclosing-if chain with an if/fi nesting scan; the shell is
// full of `if`/`fi` tokens inside quoted node/awk programs, so that stack came out as garbage (31
// "enclosing guards" for a phase that has one) and the meta-check still passed on a file with an
// arm removed. Text over the two shapes the gate actually uses is what this reads instead.
function gateFor(name, index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    const trimmed = GATE_LINES[i].trimStart();
    if (trimmed.startsWith('if ') && mentionsPhase(GATE_LINES[i], name)) return { line: i + 1, text: GATE_LINES[i].trim() };
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    const trimmed = GATE_LINES[i].trimStart();
    if (trimmed.startsWith('if ')) return { line: i + 1, text: trimmed };
  }
  return null;
}

function gateNamesFullAware(gate) {
  return Boolean(gate) && FULL_AWARE.test(gate.text);
}

function gateReadsCommitOnlyState(gate) {
 // A gate that names the NON-commit arm is not commit-only (see NON_COMMIT_ARM above).
  return Boolean(gate) && !NON_COMMIT_ARM.test(gate.text) && COMMIT_ONLY_TOKENS.some((token) => gate.text.includes(token));
}

// export-layout is the ONE phase whose registration gate (reading EXPORT_LAYOUT_SELECTED) is not
// itself --full-aware: the phase is selected from the `FULL_RANGE_BASE..HEAD` file list, so
// EXPORT_LAYOUT_SELECTED is set inside a FULL_RANGE_BASE block, and no text-local rule can see that
// dataflow. The allowance is therefore declared here AND re-checked: the block that sets
// EXPORT_LAYOUT_SELECTED=1 must still be gated on FULL_RANGE_BASE, so the allowance dies with the code
// that earns it.
const SELECTOR_VIA_FULL_RANGE = 'export-layout';

function selectorJustified() {
  const set = GATE_LINES.findIndex((line) => line.includes('EXPORT_LAYOUT_SELECTED=1'));
  if (set < 0) return false;
 // That block's own gate is the `if ... && [ -n "${CHANGE_LIST:-}" ] && ...; then` line: the `if`
 // that owns the file list the OSS-routing probe is handed (the guard form `${CHANGE_LIST:-}`, not
 // the `--files-from "$CHANGE_LIST"` the probe line carries). (The `if EXPORT_LAYOUT_SELECT="$(...)"`
 // line just below it is the command check on the probe, not the gate.)
  for (let i = set - 1; i >= 0; i -= 1) {
    const trimmed = GATE_LINES[i].trimStart();
    if (trimmed.startsWith('if ') && trimmed.includes('${CHANGE_LIST:-}')) return FULL_AWARE.test(trimmed);
  }
  return false;
}

function entryIsFullAware(entry) {
  if (gateNamesFullAware(entry.gate)) return true;
  return entry.name === SELECTOR_VIA_FULL_RANGE && selectorJustified();
}

// registrations() -> [{ name, index, line, gate }], 1-indexed lines, so every finding can be read
// against the file by eye.
function registrations() {
  const found = [];
  GATE_LINES.forEach((text, index) => {
    const match = text.match(REGISTRATION);
    if (match) found.push({ name: match[1], index, line: index + 1, gate: gateFor(match[1], index) });
  });
  return found;
}

// fullModeExempt() -> the `FULL_MODE_EXEMPT` value, read out of the variable itself rather
// than restated here, so the two cannot drift.
function fullModeExempt() {
  const assignment = GATE_SOURCE.match(/^FULL_MODE_EXEMPT="([^"]*)"/m);
  assert.ok(assignment, `FULL_MODE_EXEMPT must be declared in ${GATE_LABEL}`);
  return assignment[1].split(/\s+/).filter(Boolean);
}

function isExempt(name, entries) {
  return entries.some((entry) => {
    const pattern = entry.split(':')[0];
 // `*-selected:subsumed-by-full-tiers` is a family, not a literal phase name.
    if (pattern.includes('*')) {
      const regex = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
      return regex.test(name);
    }
    return pattern === name;
  });
}

test('FULL_MODE_EXEMPT declares a phase:reason pair for every phase kept out of --full', () => {
  const entries = fullModeExempt();
  assert.ok(entries.length > 0, `FULL_MODE_EXEMPT must not be empty in ${GATE_LABEL}`);
 // "These names are declared in one variable, FULL_MODE_EXEMPT, in tools/test-gate.sh, each
 // with its reason" -- a bare name would be an exemption nobody can review.
  for (const entry of entries) {
    assert.match(entry, /^[A-Za-z0-9*._-]+:[A-Za-z0-9*._-]+$/, `FULL_MODE_EXEMPT entry must be <name>:<reason>: ${entry}`);
  }
});

test('every commit-only-gated phase is reachable under --full, or declared exempt', () => {
  const exempt = fullModeExempt();
  const findings = [];
  for (const entry of registrations()) {
    if (!gateReadsCommitOnlyState(entry.gate)) continue;
    if (entryIsFullAware(entry)) continue;
    if (isExempt(entry.name, exempt)) continue;
    findings.push(`${entry.name} (registered at ${GATE_LABEL}:${entry.line}, gated on commit-only state by the guard at line ${entry.gate.line}) is reachable under neither --full nor --full --plan-base`);
  }
  assert.deepEqual(findings, [], `a phase guarded on commit-only state must also run under --full:\n  ${findings.join('\n  ')}`);
});

test('the eight phases each have a full-aware guard (or, for derived-fresh only, an exemption)', () => {
  const exempt = fullModeExempt();
  const all = registrations();
  const findings = [];
  for (const name of S1_PHASES) {
    const entry = all.find((item) => item.name === name);
    if (!entry) {
      if (droppedByExport(name)) continue;
      findings.push(`${name}: never registered in ${GATE_LABEL}`);
      continue;
    }
    if (entryIsFullAware(entry)) continue;
 // derived-fresh is the ONE name allowed to sit in FULL_MODE_EXEMPT instead (the
 // probe decides which). Every other name must carry the full arm itself.
    if (name === 'derived-fresh' && isExempt(name, exempt)) continue;
    findings.push(`${name} (registered at ${GATE_LABEL}:${entry.line}) has no full-aware guard`);
  }
  assert.deepEqual(findings, [], `the census set must stay covered by --full:\n  ${findings.join('\n  ')}`);
});
