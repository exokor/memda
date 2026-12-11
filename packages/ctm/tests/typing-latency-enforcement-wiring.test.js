'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('npm latency gate runs both state-sync browser scenarios headlessly', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts['test:latency'] || '',
    /CTM_STATE_SYNC=1[\s\S]*state-sync-typing-latency\.spec\.js[\s\S]*typing-under-compact-burst\.spec\.js/);
  assert.match(pkg.scripts['test:latency'] || '', /CTM_RENDER_TRACE=off/);
  assert.doesNotMatch(pkg.scripts['test:latency'], /--headed/);
  const { flattenLintScript } = require('../../../tools/lint-parallel');
  assert.match(flattenLintScript(pkg.scripts.lint, root), /main-thread-lint\.js[\s\S]*client-write-path-lint\.js/);
});

test('compact-burst scenario locks the real abuse shape and hard latency limits', () => {
  const source = read('tests/rendering/scenarios/typing-under-compact-burst.spec.js');
  assert.match(source, /BURST_BYTES\s*=\s*400\s*\*\s*1024/);
  assert.match(source, /ROLLOUT_BYTES\s*=\s*2\s*\*\s*1024\s*\*\s*1024/);
  assert.match(source, /TYPE_TEXT\s*=\s*'\/compact'/);
  assert.match(source, /TYPE_CHAR_COUNT\s*=\s*TYPE_TEXT\.length/);
  assert.match(source, /TYPE_DELAY_MS\s*=\s*80/);
  assert.match(source, /P50_LIMIT_MS\s*=\s*50/);
  assert.match(source, /P95_LIMIT_MS\s*=\s*100/);
  assert.match(source, /P99_LIMIT_MS\s*=\s*250/);
  assert.match(source, /MAX_LIMIT_MS\s*=\s*500/);
  assert.match(source, /LOAF_LIMIT_MS\s*=\s*150/);
  assert.match(source, /active-session/);
  assert.match(source, /background-session/);
  assert.match(source, /CTM_LATENCY_TEST_SLOWDOWN_MS/);
  assert.match(source, /frame-processing-started/);
  assert.match(source, /rollout-append-started/);
  assert.match(source, /frame-remainder-started/);
  assert.match(source, /rollout-remainder-started/);
  assert.match(source, /first-key-overlap/);
  assert.match(source, /perSampleOverlap/);
  assert.match(source, /MIN_DUAL_OVERLAP_SAMPLES/);
  assert.match(source, /MIN_PRODUCER_OVERLAP_SAMPLES\s*=\s*5/);
  assert.match(source, /MIN_BACKGROUND_DUAL_OVERLAP_SAMPLES\s*=\s*5/);
  assert.match(source, /MIN_ROLLOUT_OVERLAP_SAMPLES\s*=\s*8/);
  assert.match(source, /CTM_COMPACT_FRAME_DELAY_MS/);
  assert.match(source, /jsonlDrainActive/);
  assert.match(source, /readerCursor/);
  assert.match(source, /readerEntriesProcessed/);
  assert.match(source, /readerActiveToken/);
  assert.match(source, /session-stream-progress/);
  assert.match(source, /READER_OVERLAP/);
  assert.match(source, /makeRolloutRecord/);
  assert.doesNotMatch(source, /payload:\s*\{\s*type:\s*'agent_message',\s*message:\s*''/);
  assert.match(source, /frameScheduled/);
  assert.match(source, /frameInFlight/);
  assert.match(source, /rolloutScheduled/);
  assert.match(source, /rolloutInFlight/);
  assert.doesNotMatch(source, /function release\(|active-printable|background-control|workloads-released/);
  assert.match(source, /synthetic-cc/);
  assert.match(source, /tool-turn\.ansi/);
  assert.doesNotMatch(source, /frame-typing-barrier/);
  assert.match(source, /assertWorkloadsOverlapTyping/);
  const overlapSetup = source.match(/async function assertWorkloadsOverlapTyping[\s\S]*?\n}/)?.[0] || '';
  assert.doesNotMatch(overlapSetup, /window\.send|workloads-released/);
  assert.match(source, /__typingPhysicalKeySnapshot[\s\S]*probe\.expected\.started = true/);
  assert.match(source, /if \(index === 0\)[\s\S]*physicalOverlapSamples\[0\]/);
  assert.match(source, /stripRecordedSyncBoundaries/);
  assert.match(source, /frame open count[\s\S]*!== 1/);
  assert.match(source, /frame close count[\s\S]*!== 1/);
  assert.match(source, /corpus\.bytes\.copy\(body/);
  assert.doesNotMatch(source, /recordedToolOutput|Compacting context \$\{label\}|compact_\$\{label\}/);
  assert.match(source, /waitForRendererReady[\s\S]*waitForRendererSettled[\s\S]*installLatencyProbe/);
  assert.match(source,
    /if \(activeSessionId === burstSessionId\)[\s\S]*waitForRendererReady\(page, burstSessionId\)[\s\S]*else[\s\S]*waitForRendererReady\(page, activeSessionId\)/);
  assert.match(source, /preFrameSignature/);
  assert.match(source, /finalFrameSignature/);
  assert.match(source, /verifyFinalByteOrder/);
  assert.equal((source.match(/const FRAME_OPEN = '\\x1b\[\?2026h';/g) || []).length, 1);
  assert.equal((source.match(/const FRAME_CLOSE = '\\x1b\[\?2026l';/g) || []).length, 1);
});

test('compact-burst background window is derived from the scenario bounds', () => {
  const source = read('tests/rendering/scenarios/typing-under-compact-burst.spec.js');
  assert.match(source, /KEY_OVERHEAD_BOUND_MS\s*=/);
  assert.match(source, /D0_BOUND_MS\s*=/);
  assert.match(source, /BACKGROUND_FRAME_DELAY_MS\s*=/);
  assert.match(source, /deriveBackgroundWindow/);
  assert.match(source, /classifyDualShortfall/);
  assert.match(source, /cause=/);
  // The rollout witness's own sample count is wired into the derived bound, so its window
  // is checked against the eight-key worst case and not only the five-key dual one.
  assert.match(source, /minRollout:\s*MIN_ROLLOUT_OVERLAP_SAMPLES/);
  // The pinned literals (bounds = the measured maxima x 1.5, rounded up to 10 ms).
  assert.match(source, /KEY_OVERHEAD_BOUND_MS\s*=\s*60;/);
  assert.match(source, /D0_BOUND_MS\s*=\s*170;/);
  assert.match(source, /BACKGROUND_FRAME_CHUNK_BYTES\s*=\s*32\s*\*\s*1024;/);
  assert.match(source, /BACKGROUND_FRAME_FIRST_GAP_MS\s*=\s*70;/);
  assert.match(source, /BACKGROUND_FRAME_DELAY_MS\s*=\s*97;/);
  // The window inequality is asserted at spec load too; re-check it here in Node, no browser.
  assert.match(source, /if \(!BACKGROUND_BOUNDS\.ok\)[\s\S]*throw new Error\('background compact-burst window is shorter than the derived overlap bound/);

  const {
    nominalWindowMs,
    deriveBackgroundWindow,
    classifyDualShortfall,
  } = require(path.join(__dirname, 'rendering', 'helpers', 'typing-overlap-bounds.js'));

  // Parse the spec's own numbers (and the fixture's rollout chunk/delay, which the spec passes
  // through -- they must match fixtureSource's ROLLOUT_CHUNK_BYTES / ROLLOUT_CHUNK_DELAY_MS).
  const specNumber = (name) => {
    const match = source.match(new RegExp(`const ${name}\\s*=\\s*([0-9_*\\s]+);`));
    assert.ok(match, `spec constant ${name} not found`);
    return match[1].split('*').reduce((total, part) => total * Number(part.trim()), 1);
  };
  const frame = {
    totalBytes: specNumber('BURST_BYTES'),
    chunkBytes: specNumber('BACKGROUND_FRAME_CHUNK_BYTES'),
    firstGapMs: specNumber('BACKGROUND_FRAME_FIRST_GAP_MS'),
    delayMs: specNumber('BACKGROUND_FRAME_DELAY_MS'),
  };
  const rollout = {
    totalBytes: specNumber('ROLLOUT_BYTES'),
    chunkBytes: specNumber('ROLLOUT_CHUNK_BYTES'),
    delayMs: specNumber('ROLLOUT_CHUNK_DELAY_MS'),
  };
  const input = {
    typeDelayMs: specNumber('TYPE_DELAY_MS'),
    p95LimitMs: specNumber('P95_LIMIT_MS'),
    minDual: specNumber('MIN_BACKGROUND_DUAL_OVERLAP_SAMPLES'),
    minRollout: specNumber('MIN_ROLLOUT_OVERLAP_SAMPLES'),
    keyOverheadBoundMs: specNumber('KEY_OVERHEAD_BOUND_MS'),
    d0BoundMs: specNumber('D0_BOUND_MS'),
    frame,
    rollout,
  };
  assert.deepEqual(frame, {
    totalBytes: 400 * 1024, chunkBytes: 32 * 1024, firstGapMs: 70, delayMs: 97,
  });
  assert.deepEqual(rollout, { totalBytes: 2 * 1024 * 1024, chunkBytes: 32 * 1024, delayMs: 30 });

  const bounds = deriveBackgroundWindow(input);
  assert.equal(bounds.keySpacingBoundMs, 240); // TYPE_DELAY_MS 80 + P95_LIMIT_MS 100 + overhead 60
  assert.equal(bounds.requiredMs, 1130); // D0_BOUND_MS 170 + (5 - 1) * 240
  assert.equal(bounds.requiredRolloutMs, 1850); // D0_BOUND_MS 170 + (8 - 1) * 240 (rollout witness)
  assert.equal(bounds.frameNominalMs, 1137); // 70 + (13 - 2) * 97
  assert.equal(bounds.rolloutNominalMs, 1890); // 30 + (64 - 2) * 30
  assert.equal(bounds.ok, true, 'the window inequality must hold for the shipped constants');

  // The previous 34 ms chunk delay cannot carry five keys: the derived bound is what makes this
  // witness hold by construction rather than by luck.
  const previous = deriveBackgroundWindow({ ...input, frame: { ...frame, delayMs: 34 } });
  assert.equal(previous.ok, false);
  assert.equal(previous.frameNominalMs, 70 + 11 * 34);

  // The pre-fix 20 ms rollout chunk delay (1260 ms nominal) cannot carry the eight-key
  // rollout witness (1850 ms worst case) -- the previous constants are exactly the race that
  // failed on a loaded host. The derived rollout bound is what closes it.
  const previousRollout = deriveBackgroundWindow({ ...input, rollout: { ...rollout, delayMs: 20 } });
  assert.equal(previousRollout.rolloutNominalMs, 1260);
  assert.equal(previousRollout.ok, false);

  const classify = (timeline) => classifyDualShortfall({
    timeline,
    bounds: { ...bounds, d0BoundMs: input.d0BoundMs, minDual: input.minDual },
  });
  const steadySpacing = [90, 90, 90, 90, 90, 90, 90];
  assert.equal(
    classify({ D: 1200, d0: 100, spacing: [300, ...steadySpacing.slice(1)] }),
    'typing-slowed(spacing[0]=300>240)',
  );
  assert.equal(
    classify({ D: 1200, d0: 200, spacing: steadySpacing }),
    'lead-in(d0=200>170)',
  );
  assert.equal(
    classify({ D: 1000, d0: 100, spacing: steadySpacing }),
    'window(D=1000<1137)',
  );
  assert.equal(
    classify({ D: 1200, d0: 100, spacing: steadySpacing }),
    `unexplained(D=1200,d0=100,spacing=[${steadySpacing.join(',')}])`,
  );
  assert.equal(classify(null), 'unexplained(no-timeline)');
  // Chunk-0-at-zero model used by both the frame and the rollout pump.
  assert.equal(nominalWindowMs({ totalBytes: 409600, chunkBytes: 32768, firstGapMs: 70, delayMs: 97 }), 1137);
  assert.equal(nominalWindowMs({ totalBytes: 1024, chunkBytes: 1024, firstGapMs: 70, delayMs: 97 }), 0);
});

test('assertion-bites verifier executes the targeted slowdown scenario', () => {
  const pkg = JSON.parse(read('package.json'));
  const verifier = read('bin/verify-latency-assertion-bites.js');
  assert.match(pkg.scripts['test:latency:assertion-bites'] || '', /verify-latency-assertion-bites/);
  assert.match(verifier, /CTM_LATENCY_TEST_SLOWDOWN_MS/);
  assert.match(verifier, /spawnSync/);
  assert.match(verifier, /p95[\s\S]*max[\s\S]*LoAF/);
});

test('perf-smoke retains the production Codex burst route and torn-boundary assertions', () => {
  const smoke = read('scripts/perf-smoke.js');
  const smokeTest = read('tests-e2e/perf-smoke.test.js');
  assert.match(smoke, /\/api\/diagnostics\/test\/codex-burst/);
  assert.match(smoke, /runCodexBurstStorm/);
  assert.match(smokeTest, /storm must tear an ANSI sequence/);
  assert.match(smokeTest, /storm must split adjacent to UTF-8 data/);
});

test('session-stream progress is exposed only by isolated test diagnostics', () => {
  const sessionStreamApi = read('lib/api/session-stream.js');
  const devServer = read('tests/rendering/helpers/dev-server.js');
  const start = sessionStreamApi.indexOf('async function handleDiagnosticProgress');
  const end = sessionStreamApi.indexOf('\nfunction handleStreamStatus', start);
  const route = sessionStreamApi.slice(start, end);
  assert.match(route, /CTM_TEST_DIAGNOSTICS/);
  assert.match(route, /DEV_CTM_PORT/);
  assert.match(route, /3456/);
  assert.match(route, /3457/);
  assert.match(route, /getReadProgress/);
  assert.match(route, /clearReadProgress/);
  assert.match(route, /requestDiagnosticRead/);
  assert.match(route, /linkSession/);
  assert.match(route, /CTM_DATA_DIR/);
  assert.match(route, /req\.method === 'POST'/);
  assert.match(devServer, /CTM_TEST_DIAGNOSTICS:\s*'1'/);
});

test('render fixtures do not inherit primary Codex sandbox or external tunnel policy', () => {
  const devServer = read('tests/rendering/helpers/dev-server.js');
  assert.match(devServer, /CTM_CODEX_SANDBOX:\s*process\.env\.CTM_RENDER_CODEX_SANDBOX \|\| '0'/);
  assert.match(devServer, /CTM_DISABLE_MS_TUNNEL_RECOVERY:\s*'1'/);
  for (const flag of [
    'CTM_TYPING_E2E_TELEMETRY',
    'CTM_STREAM_STATUS_PATCH_V2',
    'CTM_STATE_SYNC_CLIENT_LEDGER_V2',
    'CTM_STATE_SYNC_INTERACTIVE_SUPERSEDE',
    'CTM_BROWSER_QOS_V2',
    'CTM_VISIBLE_REVISION_WATCHDOG',
  ]) {
    assert.match(devServer, new RegExp(`${flag}:\\s*process\\.env\\.CTM_RENDER_`));
  }
});

const { assessResult } = require('../bin/verify-latency-assertion-bites');
const slowdownBreaches = ['character p50=600ms', 'character p95=600ms',
  'character p99=600ms', 'character max=600ms', 'long-task amplification=7x', 'LoAF attributable=8'];
const slowdownTarget = { requiredPatterns: [/character p50=/, /character p95=/,
  /character p99=/, /character max=/, /long-task amplification=/, /LoAF attributable=/] };
const performanceLine = violations => '[typing-burst-performance] ' + JSON.stringify({ violations }) + '\n';

test('slowdown evidence requires successful correctness and all structured SLO breaches', () => {
  const result = assessResult({ status: 0, stdout: performanceLine(slowdownBreaches) }, slowdownTarget);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.violations, slowdownBreaches);
});

test('failed correctness cannot qualify the slowdown evidence', () => {
  const result = assessResult({ status: 1, stdout: performanceLine(slowdownBreaches) }, slowdownTarget);
  assert.equal(result.ok, false);
});

test('slowdown evidence rejects absent, malformed, duplicated and incomplete reports', () => {
  for (const stdout of ['', '[typing-burst-performance] {bad json}\n',
    '[typing-burst-performance] null\n', performanceLine([1]),
    performanceLine(slowdownBreaches) + performanceLine(slowdownBreaches),
    performanceLine(slowdownBreaches.slice(0, 5)),
    slowdownBreaches.join('\n') + '\n' + performanceLine([])]) {
    const result = assessResult({ status: 0, stdout }, slowdownTarget);
    assert.equal(result.ok, false, stdout);
  }
});

test('slowdown evidence rejects spawn failure and interrupted status', () => {
  assert.equal(assessResult({ error: new Error('spawn refused'), status: 0,
    stdout: performanceLine(slowdownBreaches) }, slowdownTarget).ok, false);
  assert.equal(assessResult({ status: null, stdout: performanceLine(slowdownBreaches) },
    slowdownTarget).ok, false);
});

// Render harness (tests/rendering/helpers/dev-server.js) process-group teardown: on Linux kill(-pgid, 0)
// SUCCEEDS for a group whose only members are zombies, which _processGroupState must call exiting, not
// alive (both teardown windows expired and reported group_survived_kill, "stat":"ZNs"). Kept here because
// render-dev-server-identity.test.js is frozen and tests/ is at its file-count ceiling.
const devServer = require('./rendering/helpers/dev-server.js');

const UID = process.getuid();
const zombie = (pid, stat = 'Z', uid = UID, pgid = 90001) => ({ pid, pgid, uid, stat });

test('_classifyZombieGroup: true only for a non-empty, all-ours, all-zombie snapshot', () => {
  assert.equal(devServer._classifyZombieGroup([zombie(90001)], UID), true, 'a single zombie is a dead group');
  assert.equal(devServer._classifyZombieGroup([zombie(90001, 'Zs'), zombie(90002, 'ZN')], UID), true, 'zombie stat modifiers still count');
  assert.equal(devServer._classifyZombieGroup([zombie(90001), { pid: 90002, pgid: 90001, uid: UID, stat: 'S' }], UID), false, 'a live member is not a zombie group');
  assert.equal(devServer._classifyZombieGroup([zombie(90001, 'Z', UID + 1)], UID), false, 'a foreign-uid member is not ours');
  assert.equal(devServer._classifyZombieGroup([], UID), false, 'an empty snapshot is not an exited group');
  assert.equal(devServer._classifyZombieGroup(null, UID), false, 'a failed snapshot is no evidence');
  assert.equal(devServer._classifyZombieGroup(undefined, UID), false);
});

test('_processGroupState: a signal-0 success over an all-zombie group is exiting; probeZombies gates the snapshot', () => {
  const originalKill = process.kill;
  const originalSnapshot = devServer._processGroupMembershipSnapshot;
  const originalWarn = console.warn;
  const snaps = [];
  const warnings = [];
  process.kill = () => {}; // signal 0 SUCCEEDS: the group still has members (Linux zombie semantics)
  console.warn = (message) => warnings.push(String(message));
  try {
    devServer._processGroupMembershipSnapshot = (pgid) => { snaps.push(pgid); return [zombie(90001)]; };
    assert.equal(devServer._processGroupState(90001), 'exiting', 'the default probes and classifies the zombie group');
    assert.deepEqual(snaps, [90001], 'the one-shot / window-end caller probes for zombies');
    assert.ok(warnings.some((m) => /process-group exiting \(signal 0, all members Z\)/.test(m)), 'the classification is logged');

    snaps.length = 0;
    assert.equal(devServer._processGroupState(90001, false), 'alive', 'the hot mid-window poll reports alive');
    assert.deepEqual(snaps, [], 'probeZombies:false never issues the ps snapshot');

    devServer._processGroupMembershipSnapshot = () => [zombie(90001), { pid: 90002, pgid: 90001, uid: UID, stat: 'S' }];
    assert.equal(devServer._processGroupState(90001), 'alive', 'a non-zombie member keeps today\'s alive');

    devServer._processGroupMembershipSnapshot = () => null;
    assert.equal(devServer._processGroupState(90001), 'alive', 'a failed snapshot keeps today\'s alive');
  } finally {
    process.kill = originalKill;
    console.warn = originalWarn;
    devServer._processGroupMembershipSnapshot = originalSnapshot;
  }
});
