'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const { createTerminalApplySupervisor } = require('../public/js/terminal-apply-supervisor');

const dashboard = readDashboardClientSource(path.join(__dirname, '..'));

// The mutation-queue ordering (FIFO, same-kind coalesce, depth cap, async lease hold) is the
// live subject here -- still exported from terminal-apply-supervisor.js, still called from
// index.html:10065 and `_terminalRawWriteTracked` below. The supervisor's frame-admission queue
// (offer/runQueue/completeQueue/retireQueue/queueSnapshot) is fully deleted (zero production
// callers), so there is no "a frame owns the terminal" state left to simulate from outside the
// supervisor.

test('terminal controller gates ordinary mutations via the explicit owned path', () => {
  // The frame path no longer chunks
  // writes through withOwnedTerminalMutation/_writeStateSyncFrameChunk -- applyFrame issues ONE
  // term.write() directly (public/js/state-sync-client.js). withOwnedTerminalMutation itself
  // stays for its other (non-frame) callers; only the frame-path plumbing this test used to pin
  // is gone.
  assert.match(dashboard, /withOwnedTerminalMutation\(kind, fn\)/);
  assert.match(dashboard, /scheduleTerminalMutation\(kind, fn, options\)[\s\S]*?runMutation/);
  assert.match(dashboard, /withTerminalMutation\(kind, fn\)[\s\S]*?scheduleTerminalMutation/);
});

test('tracked raw writes start their timeout only after ownership and cancel through queue drops', () => {
  const tracked = extractFunctionSource(
    dashboard,
    '_terminalRawWriteTracked',
    { kind: 'function' },
  ).text;
  const writeAt = tracked.indexOf('const write = () => new Promise');
  const timerAt = tracked.indexOf('timer = setTimeout', writeAt);
  const scheduleAt = tracked.indexOf('scheduleTerminalMutation');
  assert.ok(writeAt >= 0 && timerAt > writeAt && scheduleAt > writeAt);
  assert.match(tracked, /async:\s*true/);
  assert.match(tracked, /onDrop:\s*\(\) => \{ finish\('canceled'\); releaseMutation\(\); \}/);
  assert.match(tracked, /onError:\s*\(\) => \{ finish\('canceled'\); releaseMutation\(\); \}/);
});

test('the real production supervisor module still exports runMutation for _terminalRawWriteTracked to schedule through', () => {
  const supervisor = createTerminalApplySupervisor();
  assert.equal(typeof supervisor.runMutation, 'function');
});
