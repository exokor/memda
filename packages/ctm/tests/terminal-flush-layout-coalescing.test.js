'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));

function sourceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing source range ${startMarker}`);
  return html.slice(start, end);
}

function loadBatchLayoutHarness(flag = '1') {
  const rafs = [];
  const aligned = [];
  const followed = [];
  const affordances = [];
  const context = {
    window: { CTM_STREAM_CHROME_COALESCE: flag },
    _streamChromeCoalesceEnabled: () => flag !== '0',
    requestAnimationFrame(callback) {
      rafs.push(callback);
      return rafs.length;
    },
    cancelAnimationFrame() {},
    _alignXtermHelperTextareaToViewport(session) {
      aligned.push(session._id);
    },
    _ensureScrolledToBottom(session, opts) {
      followed.push({ id: session._id, opts });
    },
    _scheduleCodexTerminalAffordanceUpdate(session, reason) {
      affordances.push({ id: session._id, reason });
    },
  };
  vm.createContext(context);
  vm.runInContext(
    sourceBetween(
      'function _beginTerminalFlushBatchLayout(',
      '\nfunction _terminalRecentInputAgeMs(',
    ) +
      '\nthis.api = {' +
      '_beginTerminalFlushBatchLayout,' +
      '_queueTerminalFlushBatchLayout,' +
      '_settleTerminalFlushBatchLayout' +
      '};',
    context,
    { filename: indexPath },
  );
  return { api: context.api, rafs, aligned, followed, affordances };
}

test('parsed layout and follow-bottom coalesce once per writer flush batch', () => {
  const harness = loadBatchLayoutHarness();
  const session = { _id: 's1', writer: {} };

  harness.api._beginTerminalFlushBatchLayout(session, 'output');
  harness.api._queueTerminalFlushBatchLayout(session, 'parsed-1');
  harness.api._queueTerminalFlushBatchLayout(session, 'parsed-2');
  harness.api._queueTerminalFlushBatchLayout(session, 'parsed-3');
  assert.equal(harness.rafs.length, 0, 'active writes must not schedule per-chunk layout');

  harness.api._settleTerminalFlushBatchLayout(session, 'output-written');
  harness.api._queueTerminalFlushBatchLayout(session, 'follow-written', { follow: true });
  assert.equal(harness.rafs.length, 1, 'settled batch must have one latest-wins rAF');

  harness.rafs.shift()();
  assert.deepEqual(harness.aligned, [], 'follow path owns the shared helper alignment');
  assert.equal(harness.followed.length, 1);
  assert.equal(harness.followed[0].opts.flushBatch, true);
  assert.equal(harness.followed[0].opts.layout.reason, 'follow-written');
  assert.deepEqual(harness.affordances, [{ id: 's1', reason: 'follow-written' }]);
});

test('layout coalescing kill switch leaves the legacy direct layout path available', () => {
  const harness = loadBatchLayoutHarness('0');
  const session = { _id: 's1', writer: {} };

  assert.equal(harness.api._beginTerminalFlushBatchLayout(session, 'output'), null);
  assert.equal(harness.api._queueTerminalFlushBatchLayout(session, 'parsed'), false);
  assert.equal(harness.api._settleTerminalFlushBatchLayout(session, 'written'), false);
  assert.equal(session._terminalFlushBatchLayout, undefined);
  assert.equal(harness.rafs.length, 0);
  // The source-level "kill switch still routes to the legacy align path" text check
  // and the onWriteParsed parsed-seq/coalesce-branch wiring text checks are pinned in
  // lint/source-pins.json (b4-terminal-flush-onwriteparsed-wiring) -- the behavior assertions
  // above already exercise both the coalesced and legacy paths through the real harness.
});

test('follow-bottom drives xterm only: scrollToLine per call, no DOM scroll-surface reads or writes', () => {
  // xterm 6 replaced the overflow-scrolling `.xterm-viewport` with VS Code's ScrollableElement
  // Follow-bottom must therefore be
  // expressed purely through the xterm API; any querySelector for a scroll surface, and any
  // scrollTop/scrollHeight access on it, is a regression back to the dead element.
  const scrollSource = sourceBetween(
    'function _scrollTerminalToFollowBottom(',
    '\nfunction _isAtTerminalFollowBottom(',
  );
  const context = {
    _codexNativeDraftClearedViewportHoldActive: () => false,
    _clientAgentTypeForSession: () => 'shell',
    _activeTerminalHasFocus: () => false,
    _codexViewportHasPromptMarker: () => false,
    _terminalInputOwnsViewport: () => false,
    _deferTerminalMutationForRenderController: () => false,
    _terminalFollowViewportTarget: () => 9,
    _withProgrammaticTerminalScroll(_session, callback) { callback(); },
    _repairCodexIdleFooterCursor: () => false,
    requestAnimationFrame(callback) { callback(); },
    _alignXtermHelperTextareaToViewport() {},
  };
  vm.createContext(context);
  vm.runInContext(
    scrollSource + '\nthis.scroll = _scrollTerminalToFollowBottom;',
    context,
    { filename: indexPath },
  );

  const scrolledTo = [];
  const queried = [];
  const session = {
    term: {
      buffer: { active: { baseY: 9 } },
      scrollToLine(line) { scrolledTo.push(line); },
    },
    container: {
      querySelector(selector) { queried.push(selector); return null; },
    },
  };
  const layout = {};
  context.scroll(session, { deferAlign: true, layout });
  context.scroll(session, { deferAlign: true, layout });

  assert.deepEqual(scrolledTo, [9, 9]);
  assert.deepEqual(queried, [], 'follow-bottom must not look up any DOM scroll surface');
});

// "provider holds join an existing flush batch without scheduling a second align" is a
// pure source-text ordering/wiring assertion with no behavior harness in this file; pinned as
// b4-terminal-flush-provider-hold-joins-batch in lint/source-pins.json.
