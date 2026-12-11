'use strict';
// @test-inputs: ../../../tools/test-gate.sh ../../../tools/lib-test-gate-summary.sh
// (gate-overlap G0/G1 run concurrently with the test lanes):
// an overlapped gate can go silent for a long time on a broad plan.
//
// The run this file reproduces was a BROAD commit gate (the planner fell back to the legacy shell
// class routing because the delta touched gate infrastructure, and the class routing then kept the
// legacy broad lanes: G2 = ctm-unit ∥ memda-unit and G3 = ctm-changed ∥ memda-changed beside
// G0/G1 and the planned group) on a heavily loaded host. Its log holds only the planning
// block, then nothing at all, then `VERDICT: FAIL (interrupted by SIGTERM)` when the
// deadline killed it.
//
// The run's own $GATE_TMP proved the gate was NOT hung: with CTM_GATE_OVERLAP_GROUPS on, every
// group's progress observer wrote into `$GATE_TMP/overlap-<group>.progress.log`, and that file was
// only replayed by overlap_report_group in the FINAL flush -- after the last group had been
// launched AND joined. The progress log shows ctm-changed's own log growing steadily with a
// heartbeat every 2 s right up to the kill (peer runs on the same host took the same phase
// much longer, so that run was slow, not stuck). A broad plan never reaches that
// flush inside its deadline, so the operator sees a silent gate.
//
// This file pins what the fix must keep, on the REAL tools/test-gate.sh in the private
// native-counter world (tests/helpers/gate-native-counter-fixture.js):
//
//   A plan with ALL FIVE groups (G0, G1, G2, G3, planned) completes, and its transcript
//          carries every group, and every member, in canonical order;
//   Progress lines keep appearing on stdout WHILE groups run -- observed on the gate's own
//          stdout file (the commit hook's shape: an fd to a file, never a tty), because "was it
//          live?" is a timing fact and a finished transcript cannot show it;
//   The groups really overlap: on the gate's own per-group spans (epoch ms, first member's
//          start to last member's end), the window from the first group's start to the last
//          group's end is shorter than the sum of the group spans, and two groups' spans intersect.
//          Both are facts about the runs' intervals, so host load cannot make them true or false;
//          the old whole-second "total < sum of walls" also charged the gate's serial overhead;
//   CTM_GATE_OVERLAP_GROUPS=0 prints today's transcript (group order, rows and verdict
//          unchanged, no overlap artefacts) and runs the groups strictly one at a time.
//
// Nothing here touches this checkout's own gate, its queue, or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeGateNativeCounterFixture } = require('../../../tests/helpers/gate-native-counter-fixture');
const { binDirName } = require('@memda/shared/repo-root');

// The bin directory's name in THIS layout (the export renames it), never a literal.
const REPO_BIN_DIR = binDirName(__dirname);

// The five groups this gate builds, in canonical transcript order.
const GROUP_NAMES = ['G0', 'G1', 'G2', 'G3', 'planned'];

// The fixture stubs the gate's non-Node phases with a `printf` and runs the Node ones for real.
// These are the stub phases, i.e. the ones this file may make slow: overriding a NODE phase's
// command would strip the producer records validate_node_group collects from it.
const STUB_PHASES = [
  'doc-lint', 'ctm-lint', 'memda-lint', 'model-facts-lint', 'model-roles-lint',
  'parity-catalogue-lint', 'oss-isolation-lint', 'privacy',
];
// G0 is launched first and joined last, so a slow G0 is what makes the overlap measurable: the
// gate's other four groups are strictly ordered by their own evidence (G2 needs G1's Node evidence,
// G3 needs G2's unit producers, the planned group needs G3's), so only G0 can overlap all of them.
const SLOW_STUB_SECONDS = 12;

function appendPhaseOverride(world, line) {
  fs.appendFileSync(world.phasesFile, `\n${line}\n`);
}

/**
 * A world whose plan keeps ALL FIVE groups. The delta touches a `bin/test-*` path, which the
 * gate's own class routing classes `infra` -- the same reason the plan falls back to the
 * legacy broad lanes and selects G2/G3 beside G0/G1 and the planned group. `writeChanges({
 * legacy:true })` keeps the projects' contract inputs real, so there is work in every project.
 */
function makeBroadWorld(t, { slow = true } = {}) {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  world.writeChanges({ legacy: true });
  fs.writeFileSync(
    path.join(world.repoRoot, REPO_BIN_DIR, 'test-gate-fixture-broad-marker.js'),
    '// INFRA-class marker: this file only exists to route the fixture delta to the legacy broad\n'
    + '// lanes, which is what selects G2 and G3 beside G0/G1 and the planned group.\n',
  );
  if (slow) {
    for (const phase of STUB_PHASES) {
      appendPhaseOverride(world, `${world.phaseCommandVar(phase)}='sleep ${SLOW_STUB_SECONDS}'`);
    }
  }
  // The flag is pinned EXPLICITLY through the phases-file seam -- the same seam a harness uses to
  // stub a phase command, and it is resolved after that file is sourced -- so this file never
  // depends on the default.
  appendPhaseOverride(world, 'export CTM_GATE_OVERLAP_GROUPS=1');
  return world;
}

/**
 * Sample the gate's OWN stdout file while it runs and record WHEN each kind of line first became
 * readable. The buggy build's transcript carried the same progress lines in the same order, and
 * every one of them arrived in the final flush; only arrival times separate the two.
 */
function watchTranscript(stdoutPath) {
  const started = Date.now();
  const seen = { firstProgressMs: null, firstReplayMs: null, firstLaunchNoticeMs: null, progressLines: 0 };
  const sample = () => {
    let text;
    try {
      text = fs.readFileSync(stdoutPath, 'utf8');
    } catch {
      return; // the gate has not created its log yet
    }
    const now = Date.now() - started;
    if (seen.firstProgressMs === null && /^\[test-gate\] progress /m.test(text)) seen.firstProgressMs = now;
    if (seen.firstReplayMs === null && /^\[test-gate\] >>> /m.test(text)) seen.firstReplayMs = now;
    if (seen.firstLaunchNoticeMs === null && /^\[test-gate\] launched group /m.test(text)) seen.firstLaunchNoticeMs = now;
    seen.progressLines = (text.match(/^\[test-gate\] progress /gm) || []).length;
  };
  const timer = setInterval(sample, 100);
  sample();
  return { seen, stop() { clearInterval(timer); } };
}

/** The transcript reduced to what is stable run to run: group/phase order, rows and verdict. */
function normalizeGateOutput(stdout) {
  const lines = [];
  for (const line of stdout.split('\n')) {
    const verdict = /^\[test-gate\] (PASS|FAIL|INCONCLUSIVE)\s+(\S+) \(/.exec(line);
    if (verdict) {
      lines.push(`[test-gate] ${verdict[1]} ${verdict[2]}`);
      continue;
    }
    if (/^\[test-gate\] (>>> |group |--- summary ---|VERDICT: )/.test(line)) {
      lines.push(line);
      continue;
    }
    if (/^\[test-gate\] total: /.test(line)) lines.push('[test-gate] total: <wall>');
  }
  return lines.join('\n');
}

/**
 * group name -> member phase names, read from the gate's own launch notices (the overlap path's
 * `[test-gate] launched group <name>: a ∥ b` line). The replay header `[test-gate] group <name>:`
 * is only printed for a multi-member group, so the launch notice is the one surface that names
 * every group's members -- including the single-member planned group.
 */
function launchedGroups(stdout) {
  const groups = new Map();
  for (const line of stdout.split('\n')) {
    const match = /^\[test-gate\] launched group (\S+): (.*)$/.exec(line);
    if (!match) continue;
    groups.set(match[1], match[2].split(' ∥ ').map((name) => name.trim()).filter(Boolean));
  }
  return groups;
}

/** The `>>> <phase>` replay order -- the transcript's own phase sequence. */
function replayOrder(stdout) {
  return stdout.split('\n')
    .map((line) => /^\[test-gate\] >>> (\S+)$/.exec(line))
    .filter(Boolean)
    .map((match) => match[1]);
}

/** group name -> { startMs, endMs }, from the gate's own `[test-gate] overlap span` lines. */
function groupSpansOf(stdout) {
  const spans = new Map();
  for (const line of stdout.split('\n')) {
    const match = /^\[test-gate\] overlap span group=(\S+) start_ms=(\d+) end_ms=(\d+)$/.exec(line);
    if (match) spans.set(match[1], { startMs: Number(match[2]), endMs: Number(match[3]) });
  }
  return spans;
}

// One broad run, three claims.
test('a five-group broad plan completes, streams progress while its groups run, and runs its groups concurrently', async (t) => {
  const world = makeBroadWorld(t);

  const startedMs = Date.now();
  const watcher = watchTranscript(path.join(world.outputRoot, 'broad-on.stdout.log'));
  const result = await world.runGate('broad-on', ['--commit', '--no-cache']);
  watcher.stop();
  const elapsedMs = Date.now() - startedMs;

  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.ok(result.joined, 'the gate process must be joined');
  if (result.status !== 0) t.diagnostic(`broad-on transcript:\n${result.stdout}`);
  assert.equal(result.status, 0, `the broad plan must complete:\n${result.stdout.slice(-4000)}`);

  // (asserted FIRST so a regression names it): the progress lines
  // reached the gate's stdout WHILE the groups were still running. `firstReplayMs -
  // firstProgressMs` is the discriminator: the first `>>> ` line of the run opens the flush, and
  // in the build this file fixes it arrived with the progress lines in one write burst (the
  // progress log was `cat`ed at the top of the group's section), so the two were ~0 ms apart.
  assert.ok(watcher.seen.progressLines > 0, `progress lines must exist:\n${result.stdout.slice(0, 6000)}`);
  const progressGroups = new Set((result.stdout.match(/^\[test-gate\] progress group=(\S+)/gm) || []).map((line) => line.split('=')[1]));
  for (const group of GROUP_NAMES) {
    if (group === 'planned') continue; // a single-member group has no observer (nothing to watch)
    assert.ok(progressGroups.has(group), `${group} must print progress heartbeats: ${[...progressGroups]}`);
  }
  assert.notEqual(watcher.seen.firstProgressMs, null, `the first progress line was never observed on stdout:\n${result.stdout.slice(0, 6000)}`);
  assert.notEqual(watcher.seen.firstReplayMs, null, 'the first group section was never observed on stdout');
  assert.ok(
    watcher.seen.firstReplayMs - watcher.seen.firstProgressMs > 2000,
    `progress must be LIVE, not replayed at the end: first progress line at ${watcher.seen.firstProgressMs} ms, first replay at ${watcher.seen.firstReplayMs} ms (gate wall ${elapsedMs} ms)`,
  );
  // Every launch names what it started, on the gate's own stdout, before the first replay: the
  // notice is the gate's own echo, so even a failed observer cannot make the gate silent.
  assert.notEqual(watcher.seen.firstLaunchNoticeMs, null, 'the launch notice was never observed on stdout');
  assert.ok(
    watcher.seen.firstLaunchNoticeMs < watcher.seen.firstReplayMs,
    'a launch notice must be readable on stdout before the first group section',
  );

  // Every group started, in canonical order, and every member's transcript landed in the
  // same order (the group sections and the summary rows agree with the launch notices).
  const groups = launchedGroups(result.stdout);
  assert.deepEqual([...groups.keys()], GROUP_NAMES, result.stdout.slice(0, 6000));
  for (const group of ['G0', 'G1', 'G2', 'G3']) {
    assert.ok(groups.get(group).length >= 2, `${group} must be a multi-member group: ${groups.get(group)}`);
  }
  assert.deepEqual(
    replayOrder(result.stdout),
    GROUP_NAMES.flatMap((group) => groups.get(group)),
    `the replay order must be every group's members in canonical order:\n${result.stdout.slice(0, 6000)}`,
  );
  assert.match(result.stdout, /^\[test-gate\] VERDICT: PASS$/m, result.stdout);

  // The groups' runs overlap. Each group's span is its first member's start to its last
  // member's end, recorded by the gate in epoch ms. A strictly sequential gate's spans are
  // disjoint, so its window (first start -> last end) is at least their sum; only real overlap
  // makes the window shorter. No slack: the claim is about the intervals, not about how fast
  // the host ran them or how much serial overhead the gate paid between groups.
  const spans = groupSpansOf(result.stdout);
  assert.deepEqual([...spans.keys()], GROUP_NAMES, `every group must report its span:\n${result.stdout.slice(-4000)}`);
  for (const [group, span] of spans) {
    assert.ok(span.endMs >= span.startMs, `${group}: its span must not end before it starts: ${JSON.stringify(span)}`);
  }
  const all = [...spans.values()];
  const windowMs = Math.max(...all.map((span) => span.endMs)) - Math.min(...all.map((span) => span.startMs));
  const sumSpansMs = all.reduce((sum, span) => sum + (span.endMs - span.startMs), 0);
  const intersecting = [];
  for (let i = 0; i < GROUP_NAMES.length; i += 1) {
    for (let j = i + 1; j < GROUP_NAMES.length; j += 1) {
      const a = spans.get(GROUP_NAMES[i]);
      const b = spans.get(GROUP_NAMES[j]);
      if (a.startMs < b.endMs && b.startMs < a.endMs) intersecting.push(`${GROUP_NAMES[i]}/${GROUP_NAMES[j]}`);
    }
  }
  const spanText = JSON.stringify(Object.fromEntries(spans));
  t.diagnostic(`window=${windowMs}ms sum-of-group-spans=${sumSpansMs}ms intersecting=${intersecting.join(',') || 'none'} gate wall=${elapsedMs}ms`);
  assert.ok(intersecting.length > 0, `at least two groups must run at the same time: ${spanText}`);
  assert.ok(
    windowMs < sumSpansMs,
    `the groups' window must be shorter than the sum of their spans: window ${windowMs} ms vs sum ${sumSpansMs} ms: ${spanText}`,
  );

  world.cleanupSafe = true;
});

// The flag at 0 is today's gate, and strictly sequential.
test('CTM_GATE_OVERLAP_GROUPS=0 prints today\'s transcript and runs the groups one at a time', async (t) => {
  const offWorld = makeBroadWorld(t, { slow: false });
  appendPhaseOverride(offWorld, 'export CTM_GATE_OVERLAP_GROUPS=0');
  const off = await offWorld.runGate('broad-off', ['--commit', '--no-cache']);
  assert.equal(off.errorCode, null, `gate could not be spawned: ${off.errorCode}`);
  if (off.status !== 0) t.diagnostic(`broad-off transcript:\n${off.stdout}`);
  assert.equal(off.status, 0, off.stdout.slice(-4000));
  assert.match(off.stdout, /^\[test-gate\] VERDICT: PASS$/m, off.stdout);

  // Sequential: the groups appear strictly one after another -- no group's progress heartbeats
  // resume after a later group's section began, and no overlap launch notice exists.
  assert.doesNotMatch(off.stdout, /^\[test-gate\] launched group /m, 'the launch notice belongs to the flag-on path only');
  const visited = off.stdout.split('\n')
    .map((line) => /^\[test-gate\] (?:group (\S+):|progress group=(\S+))/.exec(line))
    .filter(Boolean)
    .map((match) => match[1] || match[2])
    .filter((name) => GROUP_NAMES.includes(name));
  const runs = visited.filter((name, index) => index === 0 || name !== visited[index - 1]);
  assert.equal(
    new Set(runs).size,
    runs.length,
    `a sequential run never returns to a group it left:\n${visited.slice(0, 60).join(' ')}`,
  );
  assert.deepEqual(
    runs.slice(0, 4),
    ['G0', 'G1', 'G2', 'G3'],
    `the sequential run visits the groups in canonical order:\n${visited.slice(0, 60).join(' ')}`,
  );

  // Today's transcript, byte for byte: the same groups, phases, rows and verdict as the flag-on
  // run in the same world (wall-clock numbers and the launch notices are the only differences).
  const onWorld = makeBroadWorld(t, { slow: false });
  const on = await onWorld.runGate('broad-on-compare', ['--commit', '--no-cache']);
  assert.equal(on.status, 0, on.stdout.slice(-4000));
  assert.equal(normalizeGateOutput(off.stdout), normalizeGateOutput(on.stdout), 'the flag at 0 keeps today\'s transcript');
  assert.deepEqual(replayOrder(off.stdout), replayOrder(on.stdout), 'every phase runs, in the same order, either way');

  offWorld.cleanupSafe = true;
  onWorld.cleanupSafe = true;
});
