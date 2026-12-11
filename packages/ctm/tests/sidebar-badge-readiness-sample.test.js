'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const {
  readSidebarBadgeReadinessSample,
  classifySidebarBadgeReadinessSettlement,
} = require('./rendering/helpers/sidebar-badge-readiness-sample');

test('a delayed browser observation uses its actual observation time, not dispatch time', () => {
  // Host dispatched at 100; browser became ready at 150; CDP read executes at 200.
  const root = { performance: { now: () => 200 }, __ctmReadyChipClearProbe: { s: { readyAt: 150 } },
    document: { querySelector: () => ({ textContent: 'Running' }) } };
  const sample = readSidebarBadgeReadinessSample({ sessionId: 's', t0: 0 }, { root });
  assert.deepEqual(sample, { text: 'Running', atMs: 200, readyAtMs: 150 });
  assert.equal(sample.atMs < sample.readyAtMs, false);
});
test('an actual early Running observation remains a violation', () => {
  const root = { performance: { now: () => 120 }, __ctmReadyChipClearProbe: { s: { readyAt: null } },
    document: { querySelector: () => ({ textContent: 'Running' }) } };
  const sample = readSidebarBadgeReadinessSample({ sessionId: 's', t0: 100 }, { root });
  assert.equal(sample.text, 'Running');
  assert.equal(sample.atMs, 20);
  assert.equal(sample.readyAtMs, null);
});

test('badge settlement accepts only Running or Idle at or after a finite ready signal', () => {
  const cases = [
    [{ text: 'Running', atMs: 10, readyAtMs: 10 }, 'Running'],
    [{ text: 'Idle', atMs: 11, readyAtMs: 10 }, 'Idle'],
    [{ text: 'Resuming', atMs: 11, readyAtMs: 10 }, null],
    [{ text: 'Unknown', atMs: 11, readyAtMs: 10 }, null],
    [{ text: null, atMs: 11, readyAtMs: 10 }, null],
    [{ text: 'Exited', atMs: 11, readyAtMs: 10 }, null],
    [{ text: 'Idle', atMs: 9, readyAtMs: 10 }, null],
    [{ text: 'Idle', atMs: 10, readyAtMs: null }, null],
    [{ text: 'Idle', atMs: null, readyAtMs: 10 }, null],
  ];
  for (const [sample, expected] of cases) {
    assert.equal(classifySidebarBadgeReadinessSettlement(sample), expected, JSON.stringify(sample));
  }
});

function loadBadgeTracker(context) {
  const sourcePath = path.join(__dirname, 'rendering/scenarios/resume-narration.spec.js');
  const source = fs.readFileSync(sourcePath, 'utf8');
  const trackerSource = extractFunctionSource(source, 'trackSidebarBadgeUntilReady', {
    kind: 'function',
    sourcePath,
  }).text;
  vm.runInNewContext(`${trackerSource}; globalThis.track = trackSidebarBadgeUntilReady;`, context);
  return context.track;
}

test('badge tracker settles at authoritative ready when the DOM status is Idle', async () => {
  const observations = [
    { text: 'Resuming', atMs: 5, readyAtMs: 5 },
    { text: 'Idle', atMs: 10, readyAtMs: 5 },
  ];
  let paintWaits = 0;
  const context = {
    Date: { now: () => 1000 },
    // The tracker samples once per animation frame (page.evaluate of a requestAnimationFrame
    // promise); this fake page runs that callback in the sandbox, so the sandbox owns the frame.
    requestAnimationFrame: (callback) => { paintWaits += 1; callback(); },
    readSidebarBadgeMutationProbe: () => null,
    disposeSidebarBadgeMutationProbe: () => null,
    readSidebarBadgeReadinessSample: () => null,
    classifySidebarBadgeReadinessSettlement,
  };
  const track = loadBadgeTracker(context);
  const page = {
    async evaluate(fn) {
      if (fn === context.readSidebarBadgeReadinessSample) {
        const observation = observations.shift();
        if (!observation) throw new Error('tracker polled after an Idle status settled the ready window');
        return observation;
      }
      return fn();
    },
  };

  const result = await track(page, 'session-id', 1000, Promise.resolve(), {
    readyProbeT0: 0,
    requireReadyProbe: true,
    tightSampleCount: 3,
  });

  assert.equal(result.deadlineHit, false);
  assert.equal(result.settledStatus, 'Idle');
  assert.equal(paintWaits, 2);
});

test('badge tracker retains a Running-before-ready violation', async () => {
  const observations = [
    { text: 'Running', atMs: 1, readyAtMs: null },
    { text: 'Resuming', atMs: 2, readyAtMs: 2 },
    { text: 'Idle', atMs: 3, readyAtMs: 2 },
  ];
  const context = {
    Date: { now: () => 1000 },
    requestAnimationFrame: (callback) => callback(),
    readSidebarBadgeMutationProbe: () => null,
    disposeSidebarBadgeMutationProbe: () => null,
    readSidebarBadgeReadinessSample: () => null,
    classifySidebarBadgeReadinessSettlement,
  };
  const track = loadBadgeTracker(context);
  const earlyMutation = { firstRunningDeltaMs: 1, samples: [] };
  const result = await track({
    async evaluate(fn) {
      if (fn === context.readSidebarBadgeReadinessSample) return observations.shift();
      if (fn === context.disposeSidebarBadgeMutationProbe) return earlyMutation;
      return fn();
    },
  }, 'session-id', 1000, Promise.resolve(), {
    readyProbeT0: 0,
    requireReadyProbe: true,
    tightSampleCount: 3,
  });

  assert.equal(result.sawRunning, true);
  assert.equal(result.mutationRunningAtMs, 1);
  assert.equal(result.settledStatus, 'Idle');
});
