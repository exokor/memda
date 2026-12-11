'use strict';
// @test-inputs: ../lib/landing/train-log-parser.js ../lib/landing/train.js ../lib/landing/failure-identity.js ../lib/landing/verifier-hold-probe.js ../lib/landing/verifier-tip-rerun.js
// A queue defect (`.git/landing/fence-state.json`): a HELD IDENTITY'S KEY MUST NAME A
// FILE THAT EXISTS.
//
// The defect shape: the fence can hold an identity key whose path does not exist in the tree — e.g.
// a key that names one project's file when the real file lives under another project. The phase name
// is CORRECT; only the file key was wrong.
//
// The mechanism is the runner LABEL, not the phase: the gate's plain-node launcher
// (`tools/with-test-slots.js --phase installer-selected -- node --test`, run as
// `cd $ROOT/installer && …`) prints `[run-hermetic] FAILED (…)` rows
// relative to `$ROOT/installer`, and `run-hermetic` is the label EVERY non-ctm runner writes
// (tools/test-runner-adapter/parts/01-load-cache.js:660). So a label-based guess prefixes those rows
// with the agent directory, which is the wrong file.
//
// The fix routes by the LAUNCHER the phase names (train-log-parser.js#PHASE_LAUNCHER_DIRS), exactly
// as train.js#launcherFor routes a rerun; the label is only the fallback for a phase that table does
// not know. These cases pin the parsed rows, the persisted identity key, and that the key resolves
// to a real file — plus, in the last describe, the stated hypothesis that the bad path is why the
// hold probe cannot clear the hold (it is not; see the case comment).
//
// The row shapes below are representative of a landing gate log: an `installer-selected`
// phase row and a `relay-plugin-selected` phase row, each with its own
// `▶ tests/<file>` line.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout.js');
const train = require('../lib/landing/train');
const parser = require('../lib/landing/train-log-parser');
const failureIdentity = require('../lib/landing/failure-identity');
const holdProbe = require('../lib/landing/verifier-hold-probe');
const tipRerun = require('../lib/landing/verifier-tip-rerun');
// Literal relative requires, not tooling/core-path's corePath(): this file ships to the open-source
// destination, where tooling/ (routed to the private destination only) does not exist.

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
// The project directories come from the TREE's own resolver, never a spelled-out name: the OSS export
// re-spells this layout (`packages/agent/` -> `packages/agent/`, `packages/installer/` -> `packages/installer/`, the
// brand renamed), so a literal directory is a red test in the destination
// (tools/layout-literal-lint.js). The agent directory is looked up by a brand spelling `NAME_TO_PROJECT`
// owns in BOTH trees; `installer` and `relay-plugin` are project IDs, which are stable across the
// export (those two lanes' phases are pruned from the destination's gate).
const DIRS = projectDirs();
const AGENT_DIR = DIRS[NAME_TO_PROJECT.get('memda')];
// The open-source export carries no separate `installer` project: there this tree's `packages/installer/` IS the
// installer package, classified under the installer package's workspace name (tools/lib-repo-layout.js), so that project's directory
// stands in. The relay plugin is not exported at all, so its cases run only where the project exists.
const INSTALLER_DIR = DIRS.installer || DIRS[NAME_TO_PROJECT.get('@memda/installer')];
const RELAY_DIR = DIRS['relay-plugin'];
const NO_RELAY = RELAY_DIR ? false : 'the relay-plugin project is not in this tree';
// The paths the defect's held identity key names, and the ones that really exist — DERIVED from those
// directories, so the case shows the two are different projects' files without spelling either
// directory. The defect is exactly the difference: the held key names the agent project, the real file
// lives under the installer project.
const FILE_NAME = 'migrate-big-file-e2e.test.js';
const HELD_INSTALLER = `${AGENT_DIR}/tests/${FILE_NAME}`;
const REAL_INSTALLER = `${INSTALLER_DIR}/tests/${FILE_NAME}`;
const HELD_RELAY = `${AGENT_DIR}/tests-integration/relay-setup-api.test.js`;
// The row below carries the relay lane's current spelling; the defect shape is unchanged.
const REAL_RELAY = `${RELAY_DIR}/tests-integration/relay-setup-api.test.js`;

// The files this tree really carries, under the given PROJECT directories, whose basename is `name`.
// A bounded walk on purpose: node_modules and .git are never descended into (a workspace's
// node_modules is full of symlink loops), and all this needs to know is WHERE the file lives — the
// tier directory beneath a project is a moving detail (`packages/installer/tests/` →
// `packages/installer/tests-integration/`), the project is not.
function realFilesNamed(projectDirs, name) {
  const hits = [];
  const walk = (abs, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      /* REPORT: an unreadable directory is simply not searched — the assertion below is about the
         directories this tree does carry */
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const child = `${rel}/${entry.name}`;
      // `isDirectory()` is false for a symlink, so a linked directory is listed as a file and never
      // descended into — which is what keeps this walk finite.
      if (entry.isDirectory()) walk(path.join(abs, entry.name), child);
      else if (entry.name === name) hits.push(child);
    }
  };
  for (const dir of projectDirs) walk(path.join(REPO_ROOT, dir), dir);
  return hits.sort();
}

// A gate transcript exactly as tools/test-gate.sh relays one: `[test-gate] >>> <phase>` at column 0,
// then the phase's own runner output verbatim (tools/test-gate.sh:2088 `cat "$GATE_TMP/$name.log"`).
function installerPhaseLog(rows = ['tests/migrate-big-file-e2e.test.js']) {
  return [
    '[test-gate] >>> installer-selected',
    '[slot-broker] requested capacity 18 exceeds 15 slots’ worth of ports -- clamped to 15',
    '[adapter] concurrency=3 limits filesystem=2 local-server=1 platform-service=exclusive broker=on',
    '',
    '[run-hermetic] FAIL (introduced 1, pre-existing 0)',
    `[run-hermetic] FAILED (${rows.length} file(s)):`,
    ...rows.map((row) => `  - ${row}: terminal attempt failed`),
    '[test-result] <repo>/.git/landing/evidence/x/node-evidence.y/installer-selected/artifacts/run-z/result.json',
    '',
    '[test-gate] FAIL  installer-selected (exit 1, 92s wall)',
    '',
  ].join('\n');
}

function relayPluginPhaseLog() {
  return [
    '[test-gate] >>> relay-plugin-selected',
    '[adapter] concurrency=3 limits filesystem=2 local-server=1 platform-service=exclusive broker=on',
    '',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests-integration/relay-setup-api.test.js: terminal attempt failed',
    '',
    '[test-gate] FAIL  relay-plugin-selected (exit 1, 88s wall)',
    '',
  ].join('\n');
}

function memdaPhaseLog() {
  return [
    '[test-gate] >>> memda-selected',
    '[adapter] concurrency=3 limits filesystem=2 local-server=1 platform-service=exclusive broker=on',
    '',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests/some-agent.test.js: terminal attempt failed',
    '',
  ].join('\n');
}

describe('a launcher’s rows become the real repo-relative path', () => {
  test(`an installer-selected row is ${INSTALLER_DIR}/tests/…, never ${AGENT_DIR}/tests/…`, () => {
    const parsed = parser.parseLogFailures(installerPhaseLog());
    assert.deepEqual(parsed.tests, [REAL_INSTALLER], JSON.stringify(parsed.tests));
    assert.ok(!parsed.tests.includes(HELD_INSTALLER), `the held key must not be minted: ${JSON.stringify(parsed.tests)}`);
    // The PRINTED row is untouched — it is what the launcher wrote, in the launcher's own cwd.
    assert.deepEqual(parsed.raw, ['tests/migrate-big-file-e2e.test.js'], JSON.stringify(parsed.raw));
    // …and the phase it belongs to is the one the gate printed.
    assert.deepEqual(parsed.testPhases, ['installer-selected']);
  });

  test('the persisted identity key is the one that names a real file', () => {
    const { identities } = failureIdentity.identitiesFromLog(installerPhaseLog());
    const keys = identities.map(failureIdentity.identityKey);
    assert.deepEqual(keys, [`test\u0000installer-selected\u0000${REAL_INSTALLER}`], JSON.stringify(keys));
    assert.ok(!keys.includes(`test\u0000installer-selected\u0000${HELD_INSTALLER}`), JSON.stringify(keys));
    // The defect in one line: the held key names nothing, and the file really lives in the installer
    // project (its tier beneath `packages/installer/` is not this case's subject — see `realFilesNamed`).
    assert.equal(fs.existsSync(path.join(REPO_ROOT, HELD_INSTALLER)), false, `${HELD_INSTALLER} must not exist in this tree`);
    const hits = realFilesNamed([INSTALLER_DIR], path.basename(REAL_INSTALLER));
    assert.ok(hits.length >= 1, `${path.basename(REAL_INSTALLER)} must exist somewhere under the installer project`);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, `${AGENT_DIR}/tests/${path.basename(REAL_INSTALLER)}`)), false,
      'the agent project must not carry the installer test');
  });

  test('every launcher phase the gate can name is placed by its launcher, and only memda’s own rows take the agent directory', () => {
    // tools/test-gate.sh:1081 `is_node_phase_name` — the phases the gate can hand to a runner. A phase
    // missing here falls back to the runner label, which is exactly the mis-placement this file pins.
    const GATE_NODE_PHASES = [
      'release-contracts', 'test-substrate', 'create-memda-unit', 'shared', 'ctm-unit', 'memda-unit',
      'ctm-full', 'memda-full', 'ctm-changed', 'memda-changed', 'root-selected', 'shared-storage-selected',
      'create-memda-selected', 'ctm-relay-selected', 'installer-selected', 'relay-plugin-selected',
      'ctm-selected', 'memda-selected', 'root-full',
    ];
    for (const phase of GATE_NODE_PHASES) {
      assert.ok(Object.prototype.hasOwnProperty.call(parser.PHASE_LAUNCHER_DIRS, phase), `${phase} has no launcher entry`);
    }
    // Only the agent project's OWN runner phases carry `packages/agent/`; a null dir is the repository root.
    const agentDir = AGENT_DIR;
    const ownAgent = Object.entries(parser.PHASE_LAUNCHER_DIRS)
      .filter(([, dir]) => dir === agentDir).map(([phase]) => phase).sort();
    // Sorted on both sides: the export renames these phases, which reorders a literal list.
    assert.deepEqual(ownAgent, ['memda-selected', 'memda-changed', 'memda-full', 'memda-unit'].sort());
    assert.equal(parser.PHASE_LAUNCHER_DIRS['root-selected'], null);
    assert.equal(parser.PHASE_LAUNCHER_DIRS['installer-selected'], INSTALLER_DIR);
    if (RELAY_DIR) assert.equal(parser.PHASE_LAUNCHER_DIRS['relay-plugin-selected'], RELAY_DIR);
  });

  test('relay-plugin-selected rows keep their own project directory too', { skip: NO_RELAY }, () => {
    const parsed = parser.parseLogFailures(relayPluginPhaseLog());
    assert.deepEqual(parsed.tests, [REAL_RELAY], JSON.stringify(parsed.tests));
    assert.ok(!parsed.tests.includes(HELD_RELAY), JSON.stringify(parsed.tests));
    assert.deepEqual(realFilesNamed([RELAY_DIR], path.basename(REAL_RELAY)), [REAL_RELAY]);
  });

  test('the agent project’s OWN attribution is unchanged', () => {
    const parsed = parser.parseLogFailures(memdaPhaseLog());
    assert.deepEqual(parsed.tests, [`${AGENT_DIR}/tests/some-agent.test.js`], JSON.stringify(parsed.tests));
  });

  test('the corrected key routes to a launcher that can actually run it', () => {
    // `launcherFor` is the rerun routing (train.js:800-807). The corrected key is not under either
    // project directory, so it routes to the plain-node launcher, whose cwd is the repository root —
    // and `packages/installer/tests/…` is a real path there. The held key routed INTO the agent project.
    const good = train.launcherFor(REAL_INSTALLER);
    assert.equal(good.launcher.id, 'root');
    assert.equal(good.file, REAL_INSTALLER);
    const bad = train.launcherFor(HELD_INSTALLER);
    assert.equal(bad.launcher.id, NAME_TO_PROJECT.get('memda'));
    assert.equal(bad.file, 'tests/migrate-big-file-e2e.test.js');
  });
});

// The hypothesis that the bad path is why the hold probe cannot rerun the held identity and clear the
// `load_attributed` hold is REFUTED: the path spelling is never consulted by either replay gate, so it
// cannot be why a replay does or does not happen.
//
// Evidence in source. The probe is gated BEFORE it reads an identity — `holdBeforeGate` returns null
// (no probe at all, the full gate runs) unless `probeApplies` says so (verifier-hold-probe.js:447) —
// and `probeApplies`'s candidate set is the hold REASON (`new_failure`, or `unclassified_fail` behind
// its own flag, :164-165); it is handed `state` and `due`, and no identity key is in its domain. The
// tip rerun is gated the same way (:157-161): a (holdReason, fence-decision) PAIR — `new_failure`/`hold`
// — plus a non-empty identity set. A `load_attributed` hold is therefore not replayable for a reason
// that has nothing to do with the path; the bad key is a real defect on its own merits (the cases
// above, and the base-rerun rows it mis-places), and a separate change owns making such a hold
// replayable.
//
// So each case holds the state FIXED and swaps ONLY the key — the real path for the fence's bad one —
// and shows the gate's verdict is identical: the key cannot be the cause. (The tip-rerun module is
// mid-change in this working tree toward a `load_attributed`/`hold_load` arm — the "separate change"
// above — so these cases deliberately assert the MECHANISM, not a frozen boolean that change moves.)
describe('the key spelling is not what decides whether a hold is replayed', () => {
  const KEY_BAD = `test\u0000installer-selected\u0000${HELD_INSTALLER}`;
  const KEY_REAL = `test\u0000installer-selected\u0000${REAL_INSTALLER}`;
  const OTHER = `test\u0000root-selected\u0000tests-integration/lint-contract-selection.test.js`;
  // A representative hold state: a `load_attributed` hold carrying an identity key beside an unrelated row.
  const stateFor = (key) => ({
    holdReason: 'load_attributed',
    validated: 'V',
    tip: 'T',
    holdIdentities: [OTHER, key],
    probeAt: null,
    holdAt: 1795222449150,
  });
  const due = { target: 'main', tip: 'T', validated: 'V' };

  test('probeApplies decides on the hold reason, never on a key', () => {
    assert.equal(
      holdProbe.probeApplies({ state: stateFor(KEY_BAD), due, now: 1795222450000 }),
      holdProbe.probeApplies({ state: stateFor(KEY_REAL), due, now: 1795222450000 }),
    );
    // …and what it answers here is `false`: a `load_attributed` hold is not a probe candidate
    // (verifier-hold-probe.js:164-165), so the probe never reaches `probeIdentities` at all.
    assert.equal(holdProbe.probeApplies({ state: stateFor(KEY_REAL), due, now: 1795222450000 }), false);
  });

  test('tipRerunApplies decides on the (reason, fence code) pair, never on a key', () => {
    const args = (key, decision) => ({
      decision,
      holdReason: 'load_attributed',
      identities: [failureIdentity.parseIdentityKey(OTHER), failureIdentity.parseIdentityKey(key)],
      introduced: [failureIdentity.parseIdentityKey(key)],
    });
    // Same run, bad key vs the real path: the verdict is a function of the pair, not the key.
    assert.equal(tipRerun.tipRerunApplies(args(KEY_BAD, 'hold_load')), tipRerun.tipRerunApplies(args(KEY_REAL, 'hold_load')));
    // A decision that is not the reason's own fence code is refused outright (verifier-tip-rerun.js:159-160).
    assert.equal(tipRerun.tipRerunApplies(args(KEY_REAL, 'hold')), false);
    assert.equal(tipRerun.tipRerunApplies(args(KEY_BAD, 'hold')), false);
  });

  test('the held key is read only AFTER the gate, and both spellings are re-runnable', () => {
    // `probeIdentities` parses whatever the fence holds — bad spelling included — which is the proof
    // that the path is a PAYLOAD and not a gate: it is reached only past the probe gate above, and a
    // bad key changes nothing about whether the identity can be replayed.
    assert.deepEqual(holdProbe.probeIdentities(stateFor(KEY_BAD)), [OTHER, KEY_BAD].map(failureIdentity.parseIdentityKey));
    assert.equal(tipRerun.rerunnable(failureIdentity.parseIdentityKey(KEY_BAD)), true);
    assert.equal(tipRerun.rerunnable(failureIdentity.parseIdentityKey(KEY_REAL)), true);
  });
});
