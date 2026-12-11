'use strict';

// coldPostPaintMs must be -1 on every
// path=warm row, fixing postPaintMs's stickiness (it is a SESSION field, not per-attempt — a
// warm activation repeats the preceding cold row's value verbatim, which silently double-counts
// slow cold attempts in any aggregate that averages postPaintMs across all rows).
//
// Fixture log lines in the production [resume] shape for a synthetic session id, reproduced below.
// The cold row's own paintMs/postPaintMs (1693/4467) is exactly what three LATER warm rows for the
// SAME session still carry, demonstrating the sticky-field bug this test guards against:
//
// [2026-01-01T00:00:00.000Z] [resume] agent=claude id=00000001 attempt=1 outcome=ready
//   firstByteMs=1655 frameMs=6135 exitCode=- durMs=6135 sizeMB=209 blocked=0 code=- path=cold
//   readyMs=6135 gapMs=4480 rtCount=0 coldStart=1 reason=INPUT_READY admitMs=0 spawnMs=26
//   ptyMs=38 firstOutMs=1684 paintMs=1693 postPaintMs=4467 classifyFails=6
//   lastClassifyReason=unknown rolloutIdxMs=-1 codexCfgMs=-1 skillWalkMs=-1 probes=0
//   probeWinMs=-1 evidenceSrc=optimistic readyPath=revive probeApplied=0 probeResp=0
//   probeRespMs=-1
// [2026-01-01T00:30:00.000Z] [resume] agent=claude id=00000001 attempt=1 outcome=ready
//   firstByteMs=-1 frameMs=-1 exitCode=- durMs=317 sizeMB=209 blocked=0 code=- path=warm
//   readyMs=317 gapMs=-1 rtCount=3 coldStart=0 reason=- admitMs=0 spawnMs=26 ptyMs=38
//   firstOutMs=1684 paintMs=1693 postPaintMs=4467 classifyFails=6 lastClassifyReason=unknown
//   rolloutIdxMs=-1 codexCfgMs=-1 skillWalkMs=-1 probes=0 probeWinMs=-1 evidenceSrc=optimistic
//   readyPath=revive probeApplied=0 probeResp=0 probeRespMs=-1
//
// (two more warm rows carry the identical paintMs=1693 postPaintMs=4467
// — omitted here for brevity, same fixture.)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function slice(startAnchor, endAnchor) {
  const start = src.indexOf(startAnchor);
  assert.ok(start >= 0, `anchor not found: ${startAnchor}`);
  const end = src.indexOf(endAnchor, start);
  assert.ok(end > start, `end anchor not found after start: ${endAnchor}`);
  return src.slice(start, end);
}

// Same extraction window as tests/resume-span-coverage.test.js and
// tests/resume-phase-telemetry.test.js — real _resumePhaseFields/_resumeHistoryFields bodies run
// unmodified; only the free variables outside this window are stubbed.
function buildSandbox() {
  const body = slice(
    'function _resumeAttemptTimings(state, endedAt) {',
    '\n// Clear the authoritative flag.',
  );
  const consoleLines = [];
  const sandbox = {
    process: { env: {} },
    serverConfig: {},
    console: { log: (line) => consoleLines.push(line) },
    normalizeAgentType: (t) => t || 'shell',
    detectAgentType: () => 'shell',
    recordSessionDiagnostic() {},
    _resumeAttemptTracker: { get: () => null },
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${body}\nmodule.exports = { _logResumeOutcome };`, sandbox);
  return { ...sandbox.module.exports, consoleLines };
}

function field(line, key) {
  const m = new RegExp(`\\b${key}=(-?[^\\s]+)`).exec(line);
  return m ? m[1] : undefined;
}

test('coldPostPaintMs is -1 on every path=warm row, even while the sticky postPaintMs field (unchanged) still carries the preceding cold row\'s value — the sticky-field pair the fixture above reproduces', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox();
  // Reconstructs the SAME session._wakePhases production actually holds for id=00000001: real
  // paintMs=1693/postPaintMs=4467 from the fixture above, via the real _resumePhaseFields
  // formula (paint = tuiPaintedAt - anchor, postPaintMs = promptReadyAt - tuiPaintedAt).
  const session = {
    id: '00000001-real',
    cmd: ['claude'],
    _wakePhases: {
      // anchor must be truthy (`_resumePhaseFields`'s `d()` treats a falsy anchor as "no data" —
      // 0 would wrongly read as absent), so anchor=1, not 0; deltas below are unaffected.
      activationRequestedAt: 1,
      tuiPaintedAt: 1 + 1693,
      promptReadyAt: 1 + 1693 + 4467, // => postPaintMs === 4467, matching the real cold row
    },
  };

  // First call: real cold row (matches the production line's path=cold, durMs=6135).
  _logResumeOutcome(session, 'ready', { path: 'cold', endedAt: 6135 });
  const coldLine = consoleLines[0];
  assert.equal(field(coldLine, 'postPaintMs'), '4467', 'sanity: reproduces the real cold postPaintMs');
  assert.equal(field(coldLine, 'coldPostPaintMs'), '4467', 'coldPostPaintMs mirrors postPaintMs on path=cold');

  // Second/third calls reuse the SAME session object with its SAME _wakePhases — exactly how
  // production's later warm activations for id=00000001 still read postPaintMs=4467 from the
  // earlier cold attempt (the bug). readyMs is supplied explicitly on the warm path, matching
  // the real 317ms/136ms warm durations.
  _logResumeOutcome(session, 'ready', { path: 'warm', readyMs: 317, rtCount: 3 });
  const warmLine1 = consoleLines[1];
  assert.equal(field(warmLine1, 'postPaintMs'), '4467', 'postPaintMs itself stays untouched (historical compatibility)');
  assert.equal(field(warmLine1, 'coldPostPaintMs'), '-1', 'coldPostPaintMs must be -1 on path=warm');

  _logResumeOutcome(session, 'ready', { path: 'warm', readyMs: 136, rtCount: 4 });
  const warmLine2 = consoleLines[2];
  assert.equal(field(warmLine2, 'postPaintMs'), '4467');
  assert.equal(field(warmLine2, 'coldPostPaintMs'), '-1');
});
