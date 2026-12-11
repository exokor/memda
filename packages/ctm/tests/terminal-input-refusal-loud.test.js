'use strict';

// Every silently refused/dropped keystroke becomes visible -- a toast that RE-ARMS while the same
// blocker keeps refusing, the history-viewport gate routed through the same path, and the client
// 10ms dedup counted into the same window beacon with no toast.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const runtime13Path = path.join(root, 'public', 'js', 'terminal', 'runtime-13.js');
const runtime13 = fs.readFileSync(runtime13Path, 'utf8');

const names = [
  '_terminalInputRefusedToastCopy',
  '_flushTerminalInputRefusedWindow',
  '_noteTerminalInputRefusedWindowBeacon',
  '_noteTerminalInputRefused',
];
const combinedSource = names
  .map((name) => extractFunctionSource(runtime13, name, { kind: 'function', sourcePath: runtime13Path }).text)
  .join('\n\n');

function fakeClock(startAt = 1_000_000) {
  const clock = { t: startAt };
  const pending = new Map();
  let seq = 0;
  return {
    Date: { now: () => clock.t },
    setTimeout: (cb, delay) => {
      const id = ++seq;
      pending.set(id, { at: clock.t + Math.max(0, Number(delay) || 0), cb });
      return id;
    },
    clearTimeout: (id) => { pending.delete(id); },
    advance(ms) {
      clock.t += ms;
      const due = [...pending.entries()].filter(([, row]) => row.at <= clock.t).sort((a, b) => a[1].at - b[1].at);
      for (const [id, row] of due) {
        if (!pending.has(id)) continue;
        pending.delete(id);
        row.cb();
      }
    },
    tick(ms) { clock.t += ms; },
  };
}

function makeHarness() {
  const outbound = [];
  const toasts = [];
  const timers = fakeClock();
  const context = {
    Number, String, Math, Array, Set,
    Date: timers.Date,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    TERMINAL_INPUT_REFUSED_TOAST_REARM_MS: 10000,
    TERMINAL_INPUT_REFUSED_WINDOW_MS: 10000,
    send(message) { outbound.push(message); return true; },
    toast(message, opts) { toasts.push({ message, opts }); },
    _terminalBootstrapFailureReasonLabel: () => '',
    _renderResumeChip: () => {},
    _reportResumeBeacon: () => {},
    _resumeClientSessionId: (s) => s?.id || s?._id || '',
  };
  vm.createContext(context);
  vm.runInContext(combinedSource, context);
  return { context, outbound, toasts, timers };
}

test('refusals for the SAME blocker re-arm the toast every 10s, one window beacon per 10s window', () => {
  const { context, outbound, toasts, timers } = makeHarness();
  const s = { id: 's1' };

  context._noteTerminalInputRefused(s, 'activation_pending');
  assert.equal(toasts.length, 1, 'first refusal toasts once');
  assert.equal(outbound.length, 0, 'the window beacon has not closed yet');

  // Keep refusing for 9s: no re-arm yet (under the 10s cadence), no beacon yet either.
  timers.tick(9000);
  context._noteTerminalInputRefused(s, 'activation_pending');
  assert.equal(toasts.length, 1, 'no re-arm before 10s has elapsed since the last toast');

  // Cross the 10s mark for the toast re-arm.
  timers.tick(1500);
  context._noteTerminalInputRefused(s, 'activation_pending');
  assert.equal(toasts.length, 2, 'toast re-arms once 10s have elapsed while refusals keep arriving');

  // The window timer (started on the first refusal) closes at 10s -- exactly one beacon,
  // carrying the total count accumulated over the window.
  timers.advance(0);
  assert.equal(outbound.length, 1, 'exactly one window beacon fires when the window closes');
  const [beacon] = outbound;
  assert.equal(beacon.type, 'client-diag');
  assert.equal(beacon.id, 's1');
  assert.equal(beacon.event, 'input-refused');
  assert.equal(beacon.details.reason, 'activation_pending');
  assert.equal(beacon.details.windowMs, 10000);
  assert.equal(beacon.details.count, 3, 'every refusal in the window is counted');
});

test('retired: history_viewport has no reader-specific copy and falls back to the default lock copy', () => {
  const { context } = makeHarness();

  // The history-viewport gate no longer
  // routes generated data here, so the "Key not sent" copy is deleted. A missing key must not
  // resurrect a reader-specific string -- it returns the default lock copy.
  const copy = context._terminalInputRefusedToastCopy({}, 'history_viewport');
  assert.doesNotMatch(copy, /Key not sent/);
  assert.equal(copy, 'Input is locked while CTM verifies the live terminal.');
});

test('a read-only secondary viewer refusal names the other controller, not a verification wait', () => {
  const { context } = makeHarness();

  // A read-only secondary viewer means another window or device holds the input lease, so the
  // generic "CTM verifies the live terminal" sentence is wrong: typing here asks for control back.
  assert.equal(
    context._terminalInputRefusedToastCopy({}, 'read_only'),
    'Another window or device is controlling this terminal. Typing here asks to take it over.',
  );

  // The neighbouring blockers keep the generic sentence -- CTM IS verifying the live terminal
  // for those, and an unknown blocker has nothing better to say.
  for (const blocker of ['activation_pending', 'lease_stale', 'some_unknown_blocker']) {
    assert.equal(
      context._terminalInputRefusedToastCopy({}, blocker),
      'Input is locked while CTM verifies the live terminal.',
      `${blocker} keeps the generic verification copy`,
    );
  }
});

test('dedup drops are counted into the window beacon with no toast', () => {
  const { context, outbound, toasts, timers } = makeHarness();
  const s = { id: 's3' };

  context._noteTerminalInputRefusedWindowBeacon(s, 'dedup');
  context._noteTerminalInputRefusedWindowBeacon(s, 'dedup');
  assert.equal(toasts.length, 0, 'dedup never toasts');

  timers.advance(10000);
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].details.reason, 'dedup');
  assert.equal(outbound[0].details.count, 2);
});

test('a reason change flushes the prior window early instead of merging counts', () => {
  const { context, outbound, timers } = makeHarness();
  const s = { id: 's4' };

  context._noteTerminalInputRefusedWindowBeacon(s, 'activation_pending');
  context._noteTerminalInputRefusedWindowBeacon(s, 'activation_pending');
  timers.tick(500);
  context._noteTerminalInputRefusedWindowBeacon(s, 'route_unavailable');

  assert.equal(outbound.length, 1, 'the reason change flushes the closed window immediately');
  assert.equal(outbound[0].details.reason, 'activation_pending');
  assert.equal(outbound[0].details.count, 2);

  timers.advance(10000);
  assert.equal(outbound.length, 2);
  assert.equal(outbound[1].details.reason, 'route_unavailable');
  assert.equal(outbound[1].details.count, 1);
});

// Typing returns to live (incident: 26 keystrokes refused for 68 s while the composer was visible). The live gate in
// _handleTerminalData (nested in createTerminal, so sliced from index.html) closes the reader for a keystroke and falls through to
// the normal path; terminal-generated data (focus reports, device replies, mouse reports) is not a keystroke and is dropped
// silently, exactly as the live path drops it.
function gateHarness(readerActive) {
  const htmlPath = path.join(root, 'public', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const handler = extractFunctionSource(html, '_handleTerminalData', { kind: 'function', sourcePath: htmlPath }).text;
  const mouse = html.match(/^const _isTerminalMouseReport = .*;$/m)[0];
  const exits = [];
  const refused = [];
  const reachedNormalPath = [];
  const dropCalls = [];
  // One shared controller object so the gate's hv.blockedKeystrokes increments stay observable.
  const hv = { blockedKeystrokes: 0 };
  const protocol = require('../public/js/terminal-query-protocol.js');
  const context = {
    HISTORY_VIEWPORT_EXIT_BYTES: new Set(['\x1b', '\x1b[F', '\x1bOF', '\x1b[4~']),
    id: 's1',
    state: { sessions: new Map([['s1', { id: 's1' }]]) },
    window: {
      TerminalHistoryViewport: {
        isActive: () => readerActive,
        get: () => hv,
        exit: (sid, opts) => { exits.push({ sid, opts }); return true; },
      },
      CTMTerminalQueryProtocol: protocol,
    },
    _noteTerminalInputRefused: (s, kind) => { refused.push(kind); },
    _terminalInputSubmitsComposer: () => false,
    _newTypingInteractionId: () => 'i1',
    // Stop the normal path right after the drop probe, with no refusal: reachedNormalPath already
    // recorded the delivery, so this only keeps the sliced handler from walking into admission.
    isSessionVisibleInSplit: () => false,
    // Models the real runtime-15 helper: true iff the byte classifier recognises the data. The
    // gate's reader branch calls it with source 'history-reader'; the normal path calls it with two
    // arguments, so a call whose source is undefined proves the data reached the normal input path.
    _shouldDropTerminalDeviceReply: (s, data, source) => {
      dropCalls.push({ data, source });
      if (source === undefined) reachedNormalPath.push(data);
      return protocol.classifyHostBoundReply(data) !== null;
    },
    Date,
  };
  vm.createContext(context);
  vm.runInContext(`${mouse}\n${handler}\n;globalThis._h = _handleTerminalData;`, context);
  return {
    send: (data) => context._h(data),
    exits,
    refused,
    reachedNormalPath,
    dropCalls,
    blockedKeystrokes: () => hv.blockedKeystrokes,
  };
}

test('typing returns to live: a keystroke closes the open reader, is delivered through the normal path, and is never refused', () => {
  const g = gateHarness(true);
  g.send('a');
  assert.equal(g.exits.length, 1, 'the reader closed');
  assert.equal(g.exits[0].opts.by, 'typed', 'tagged as closed by typing');
  assert.deepEqual(g.reachedNormalPath, ['a'], 'the same data continued to the normal input path');
  assert.deepEqual(g.refused, [], 'no history_viewport refusal, no toast');
});

test('typing returns to live: Escape/End close the reader without delivering; focus reports, device replies and mouse reports are dropped silently, never close it and never pass', () => {
  const g = gateHarness(true);
  g.send('\x1b');
  assert.equal(g.exits.length, 1);
  assert.equal(g.exits[0].opts, undefined, 'Escape exits as a key');
  assert.deepEqual(g.reachedNormalPath, [], 'Escape is not delivered');
  for (const data of ['\x1b[I', '\x1b[O', '\x1b[0n', '\x1b[?62;4c', '\x1b[<0;10;5M', '\x1b[M !!']) {
    g.send(data);
  }
  assert.equal(g.exits.length, 1, 'terminal-generated data never closes the reader');
  assert.deepEqual(g.reachedNormalPath, [], 'nor does it reach the input path');
  assert.deepEqual(g.refused, [], 'generated data is no longer refused: no toast, no input-refused beacon');
  const readerDrops = g.dropCalls.filter((c) => c.source === 'history-reader');
  assert.deepEqual(readerDrops.map((c) => c.data), ['\x1b[I', '\x1b[O', '\x1b[0n', '\x1b[?62;4c'],
    'the 4 non-mouse generated inputs go through the silent device-reply drop, tagged history-reader');
  assert.equal(g.dropCalls.filter((c) => c.source === undefined).length, 0,
    'none of the generated data reached the normal input path');
  assert.equal(g.blockedKeystrokes(), 6, 'every generated input is counted by the reader');
});

test('typing returns to live: a focus storm (200 alternating reports) is dropped silently and counted, never refused', () => {
  const g = gateHarness(true);
  for (let i = 0; i < 200; i++) g.send(i % 2 === 0 ? '\x1b[I' : '\x1b[O');
  assert.deepEqual(g.refused, [], 'no refusal window is opened by a focus storm');
  assert.equal(g.exits.length, 0, 'the reader stays open through the storm');
  assert.deepEqual(g.reachedNormalPath, [], 'nothing reaches the input path');
  assert.equal(g.dropCalls.length, 200, 'each focus report takes the silent drop once');
  assert.ok(g.dropCalls.every((c) => c.source === 'history-reader'));
  assert.equal(g.blockedKeystrokes(), 200);
});

test('typing returns to live: with no reader open the gate does not touch it', () => {
  const g = gateHarness(false);
  g.send('a');
  assert.deepEqual(g.exits, []);
  assert.deepEqual(g.reachedNormalPath, ['a']);
});

test('the revived chip is cleared after the device-reply classifier, never before it', () => {
  const htmlPath = path.join(root, 'public', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const handler = extractFunctionSource(html, '_handleTerminalData', { kind: 'function', sourcePath: htmlPath }).text;
  const clearAt = handler.indexOf('CtmRevivedChip.clear(');
  assert.ok(clearAt > 0);
  assert.ok(clearAt > handler.indexOf('_shouldDropTerminalDeviceReply('));
  const line = handler.split('\n').find((l) => l.includes('CtmRevivedChip.clear('));
  assert.ok(line.includes('!_isTerminalMouseReport(data)'));
  assert.equal(handler.split('CtmRevivedChip.clear(').length - 1, 1);
});

// the real runtime-15 _shouldDropTerminalDeviceReply, sliced into a vm: the reader gate passes a
// source tag, two-argument callers keep today's source. Stubbed send/_resumeStateForSession only --
// plus the two focus-report helpers the drop path now calls, which this file only needs to be
// PRESENT: their own behaviour is covered by tests/terminal-focus-report-trigger.test.js.
function deviceReplyHarness(resumeState) {
  const runtime15Path = path.join(root, 'public', 'js', 'terminal', 'runtime-15.js');
  const runtime15 = fs.readFileSync(runtime15Path, 'utf8');
  const dropped = extractFunctionSource(runtime15, '_shouldDropTerminalDeviceReply', { kind: 'function', sourcePath: runtime15Path }).text;
  const outbound = [];
  const context = {
    String, Date,
    send: (message) => { outbound.push(message); return true; },
    _resumeStateForSession: () => resumeState,
    _takeFocusReportTrigger: () => 'unknown',
    _tallyFocusReport: () => {},
    window: { CTMTerminalQueryProtocol: require('../public/js/terminal-query-protocol.js') },
  };
  vm.createContext(context);
  vm.runInContext(`${dropped}\n;globalThis._drop = _shouldDropTerminalDeviceReply;`, context);
  return { drop: context._drop, outbound };
}

test('_shouldDropTerminalDeviceReply: an explicit source tag is reported, and the classifier still decides', () => {
  const g = deviceReplyHarness(undefined);
  const s = { _id: 'sX' };

  assert.equal(g.drop(s, '\x1b[I', 'history-reader'), true);
  // The beacon object is built inside the vm realm, so normalise it before a strict comparison.
  assert.deepEqual(JSON.parse(JSON.stringify(g.outbound)), [{
    type: 'client-diag',
    id: 'sX',
    event: 'device-reply-dropped',
    details: { kind: 'focus', source: 'history-reader', len: 3, trigger: 'unknown' },
  }], 'the reader tag wins over the resume/onData default');
  assert.equal(s._suppressedTerminalGeneratedInputKind, 'focus', 'the classifier still stamps the session');
});

test('_shouldDropTerminalDeviceReply: two-argument callers keep the old source behaviour', () => {
  const onData = deviceReplyHarness(undefined);
  onData.drop({ _id: 'sY' }, '\x1b[I');
  assert.equal(onData.outbound[0].details.source, 'onData');

  const queued = deviceReplyHarness({ inputEnabled: false });
  queued.drop({ _id: 'sZ' }, '\x1b[I');
  assert.equal(queued.outbound[0].details.source, 'resume-queue');
});

test('_shouldDropTerminalDeviceReply: typed data is not a device reply — it is not dropped and sends nothing', () => {
  const g = deviceReplyHarness(undefined);
  assert.equal(g.drop({ _id: 'sX' }, 'a', 'history-reader'), false);
  assert.deepEqual(g.outbound, []);
});
