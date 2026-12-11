'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { waitForTerminalOutput } = require('./rendering/helpers/terminal-helpers');
const TerminalWriteOutcome = require('../public/js/terminal-write-outcome');
const TerminalProjectionWriter = require('../public/js/terminal-projection-writer');
const {
  installTerminalMarkerBufferProbe,
  readTerminalMarkerBufferProbe,
  disposeTerminalMarkerBufferProbe,
} = require('./rendering/helpers/terminal-marker-buffer-probe');

function outputWaitFixture({ cleanupError } = {}) {
  const marker = 'PARSED_MARKER';
  const timers = new Map();
  const frames = [];
  const parsedListeners = new Set();
  let rows = [''];
  let parseCallback;
  let dropped;
  let cleanupAttempts = 0;
  const term = {
    buffer: { active: { get length() { return rows.length; }, getLine: index => ({ translateToString: () => rows[index] }) } },
    write(_data, callback) { parseCallback = callback; },
    onWriteParsed(callback) {
      parsedListeners.add(callback);
      return { dispose() {
        cleanupAttempts += 1;
        parsedListeners.delete(callback);
        if (cleanupError) throw cleanupError;
      } };
    },
  };
  const session = { _id: 'target', term, writer: { queue: marker, scheduled: false, _chunking: false, _writeGeneration: 1, _snapshotGen: 0 }, _bannerCleared: true };
  const state = { activeTab: 'target', sessions: new Map([['target', session]]) };
  const context = {
    state, window: null, _ctmState: state, document: { querySelector: () => null },
    isSessionVisibleInSplit: () => false,
    TerminalWriteOutcome, TerminalProjectionWriter,
    setTimeout(callback, ms) { const id = timers.size + 1; timers.set(id, { callback, ms }); return id; },
    clearTimeout: id => timers.delete(id), requestAnimationFrame: callback => frames.push(callback),
    TERMINAL_WRITE_TIMEOUT_MS: 2000,
    _terminalWriteIsDestructive: () => false,
    _terminalRenderStartWrite: () => ({}), _terminalRenderFinishWrite() {},
    _markTerminalProgrammaticScroll() {}, _requestTerminalPaintNudge() {},
    _trackTerminalSyncModeAfterWrite() {}, _maybeForceCodexComposerReflowNudge() {},
    _flowNoteApplied() {}, _flowResyncDrained() {},
    _terminalPresentationIntegration: { noteParsed() {} }, _requestStateSyncKeyframe() {},
    _codexSyntheticMaintenanceBlocked: () => false,
    _terminalCoalesceInteractiveSynchronizedFrames: (_s, data) => data,
    _ctmCodexNativePendingCompletionActive: () => false,
    _codexNativeComposerStyleSemanticPromptBatch: (_s, data) => data,
    _terminalClassifyChunkPayload: () => null, _terminalChunkSizeForWrite: () => 4096,
    TERMINAL_BULK_CHUNK_SIZE: 4096, _notifyTerminalWriterFlushCompletion() {},
    _terminalRenderCheckFullyRendered() {}, _clearStaleTerminalScrollLock() {},
    _shouldTerminalAutoFollow: () => true, _terminalShouldHoldOpenSynchronizedQueue: () => false,
    _stripCodexStaleSubmittedPromptRowsFromFrame: (_s, data) => data,
    _isClientCodexIdlePromptRedraw: () => false,
    _ctmLocalEchoClearAfterServerOutput() {}, _installCodexBusyPromptBelowWorkingMask() {},
    _reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput() {}, _isClientCodexSession: () => false,
    _isCodexRedraw: () => false, _scheduleCodexNativeComposerMaintenance: () => true,
    _codexNativeComposerAcknowledgeProviderNavigationOutput() {},
  };
  context.window = context;
  vm.createContext(context);
  const source = readDashboardClientSource(path.join(__dirname, '..'));
  vm.runInContext(['_terminalRawWriteTracked', '_terminalWriteTrackedAsync', '_terminalWriteTracked', 'chunkedWrite', '_scheduleTerminalWriterQueueFlush']
    .map(name => extractFunctionSource(source, name).text).join('\n'), context);
  const options = [];
  const page = {
    afterWait() {},
    evaluate: async (callback, argument) => { context.argument = argument; return vm.runInContext(`(${callback.toString()})(argument)`, context); },
    async waitForFunction(callback, argument, opts) {
      options.push(opts);
      const ready = await this.evaluate(callback, argument);
      await this.afterWait(options.length);
      if (!ready) throw new Error('controlled poll: output not yet parsed');
      return ready;
    },
  };
  return {
    marker, page, session, state, options, context,
    setRows: value => { rows = value; },
    flush(mode = 'write') {
      if (mode !== 'write') session.terminalRenderController = {
        scheduleTerminalMutation(_source, _write, opts) { dropped = opts.onDrop; return { executed: false, queued: mode === 'queued' }; },
      };
      assert.equal(context._scheduleTerminalWriterQueueFlush(session, 'target', 'output'), true);
      frames.shift()();
      assert.equal(session.writer.queue, '');
      assert.equal(session.writer.scheduled, false);
      assert.equal(session.writer._chunking, false, 'small writes never set the large-chunk flag');
    },
    parse(value = [marker]) { rows = value; parseCallback(); for (const callback of parsedListeners) callback(); },
    cancel: () => dropped(),
    expire() { [...timers.values()].find(timer => timer.ms === 2000).callback(); },
    get observers() { return parsedListeners.size; },
    get cleanupAttempts() { return cleanupAttempts; },
    get probes() { return Object.keys(context).filter(key => key.startsWith('__ctmOutputWait_')); },
  };
}

for (const phase of ['wait', 'install', 'falsy-wait']) {
  test(`output wait preserves the original ${phase} failure when observer cleanup also rejects`, async (t) => {
    const original = phase === 'falsy-wait' ? undefined : Object.freeze(new TypeError('original failure sentinel A'));
    const cleanup = new Error('cleanup failure sentinel B');
    const fixture = outputWaitFixture({ cleanupError: cleanup });
    const warning = t.mock.method(console, 'warn', () => {});
    if (phase === 'install') {
      const evaluate = fixture.page.evaluate;
      fixture.page.evaluate = async (callback, argument) => {
        const result = await evaluate(callback, argument);
        if (typeof argument === 'object') throw original;
        return result;
      };
    } else fixture.page.afterWait = async () => { throw original; };
    await waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }).then(
      () => assert.fail('the original wait/install failure must reject'),
      error => assert.strictEqual(error, original, 'preserve the original value, type, identity and message'),
    );
    assert.equal(fixture.cleanupAttempts, 1);
    assert.equal(fixture.observers, 0);
    assert.deepEqual(fixture.probes, [], 'the actual VM cleanup finally deletes the probe even when its disposer rejects');
    assert.equal(warning.mock.callCount(), 1);
    assert.strictEqual(warning.mock.calls[0].arguments[1], cleanup, 'report the secondary cleanup failure');
  });
}

test('successful parsed-buffer wait still rejects its exact observer cleanup error', async () => {
  const cleanup = new Error('cleanup failure sentinel B');
  const fixture = outputWaitFixture({ cleanupError: cleanup });
  fixture.page.afterWait = async phase => {
    if (phase !== 1) return;
    fixture.flush();
    fixture.parse();
  };
  await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }), error => error === cleanup);
  assert.equal(fixture.cleanupAttempts, 1);
  assert.equal(fixture.observers, 0);
  assert.deepEqual(fixture.probes, []);
});

for (const disposition of ['held-small', 'refused', 'canceled', 'timeout', 'superseded', 'missing-writer']) {
  test(`output wait cannot infer active parsing from queue drain: ${disposition}`, async () => {
    const fixture = outputWaitFixture();
    fixture.page.afterWait = async phase => {
      if (phase !== 1) return;
      if (disposition === 'missing-writer') { fixture.session.writer = null; return; }
      fixture.flush(disposition === 'refused' ? 'refused' : disposition === 'canceled' ? 'queued' : 'write');
      if (disposition === 'canceled') fixture.cancel();
      if (disposition === 'timeout') fixture.expire();
      if (disposition === 'superseded') {
        fixture.session.writer._writeGeneration += 1;
        fixture.session.writer._snapshotGen += 1;
        fixture.parse();
        fixture.setRows(['']);
      }
    };
    // The fake page never waits; 54_321 is a marker the helper must forward to every wait.
    await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target', timeout: 54_321 }), /not yet parsed/);
    assert.equal(fixture.observers, 0, 'observer disposed after failure');
    assert.ok(fixture.options.every(options => options.timeout === 54_321));
  });
}

test('output wait retains a real matched parsed-buffer observation after subsequent scroll-out', async () => {
  const fixture = outputWaitFixture();
  fixture.page.afterWait = async phase => {
    if (phase !== 1) return;
    fixture.flush();
    fixture.parse();
    fixture.setRows(['subsequent output']);
  };
  await waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' });
  assert.equal(fixture.observers, 0);
  assert.ok(fixture.options.every(options => options.timeout === 0));
});

test('output wait does not bless a raw marker erased within the same atomic parse', async () => {
  const fixture = outputWaitFixture();
  fixture.page.afterWait = async phase => {
    if (phase !== 1) return;
    fixture.flush();
    fixture.parse(['final screen without marker']);
  };
  await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }), /not yet parsed/);
  assert.equal(fixture.observers, 0);
});

test('no-op parsed observer loses scroll-out proof despite a real completed write callback', async () => {
  const fixture = outputWaitFixture();
  fixture.session.term.onWriteParsed = () => ({ dispose() {} });
  fixture.page.afterWait = async phase => {
    if (phase !== 1) return;
    fixture.flush();
    fixture.parse();
    fixture.setRows(['subsequent output']);
  };
  await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }), /not yet parsed/);
});

for (const field of ['_writeGeneration', '_snapshotGen']) {
  test(`retained positive parsed-buffer proof is fenced after ${field} advances`, async () => {
    const fixture = outputWaitFixture();
    fixture.page.afterWait = async phase => {
      if (phase !== 1) return;
      fixture.flush();
      fixture.parse();
      fixture.setRows(['']);
      fixture.session.writer[field] += 1;
    };
    await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }), /not yet parsed/);
    assert.equal(fixture.observers, 0);
  });
}

for (const replacement of ['session', 'terminal', 'writer']) {
  test(`retained parsed-buffer proof cannot cross a replaced ${replacement}`, async () => {
    const fixture = outputWaitFixture();
    fixture.page.afterWait = async phase => {
      if (phase !== 1) return;
      fixture.flush();
      fixture.parse();
      fixture.setRows(['']);
      if (replacement === 'session') fixture.state.sessions.set('target', { ...fixture.session });
      else if (replacement === 'terminal') fixture.session.term = { buffer: fixture.session.term.buffer };
      else fixture.session.writer = { ...fixture.session.writer };
    };
    await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }), /not yet parsed/);
    assert.equal(fixture.observers, 0);
  });
}

test('output wait preserves hidden receipt and newline/soft-wrap buffer matches', async () => {
  for (const [rows, needle] of [[['first', 'second'], 'first\nsecond'], [['soft', 'wrap'], 'softwrap']]) {
    const fixture = outputWaitFixture();
    fixture.setRows(rows);
    await waitForTerminalOutput(fixture.page, needle, { sessionId: 'target' });
    assert.equal(fixture.observers, 0);
  }
  const hidden = outputWaitFixture();
  hidden.state.activeTab = 'other';
  await waitForTerminalOutput(hidden.page, hidden.marker, { sessionId: 'target' });
  assert.equal(hidden.session.writer.queue, hidden.marker, 'hidden receipt does not force a write');
  assert.equal(hidden.observers, 0);
});

test('non-active visible split output requires the held small write to parse', async () => {
  const fixture = outputWaitFixture();
  fixture.state.activeTab = 'other';
  fixture.context.isSessionVisibleInSplit = id => id === 'target';
  fixture.page.afterWait = async phase => { if (phase === 1) fixture.flush(); };
  await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }), /not yet parsed/);
  assert.equal(fixture.observers, 0);
});

for (const visibility of ['absent', 'unknown']) {
  test(`non-active output cannot claim hidden receipt with ${visibility} split visibility`, async () => {
    const fixture = outputWaitFixture();
    fixture.state.activeTab = 'other';
    if (visibility === 'absent') delete fixture.context.isSessionVisibleInSplit;
    else fixture.context.isSessionVisibleInSplit = () => undefined;
    await assert.rejects(waitForTerminalOutput(fixture.page, fixture.marker, { sessionId: 'target' }), /not yet parsed/);
    assert.equal(fixture.observers, 0);
  });
}

test('pre-click write probe retains a 10ms buffer commit when the test reads at 262ms', () => {
  let now = 0;
  let observer;
  let parsed;
  let disposed = false;
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observer = this; this.disconnected = false; }
    observe() {}
    disconnect() { this.disconnected = true; }
  }
  const session = { term: null };
  const root = { _ctmState: { sessions: new Map([['session-1', session]]) } };
  const environment = {
    root,
    document: { body: {}, getElementById: () => null },
    MutationObserver: FakeMutationObserver,
    now: () => now,
    setTimeout: () => 1,
    clearTimeout() {},
  };
  assert.equal(installTerminalMarkerBufferProbe({
    sessionId: 'session-1', marker: 'CACHED_READY', maxRows: 50,
  }, environment), true);
  root.__ctmTerminalMarkerBufferProbe.entries['session-1'].beginClick(0);

  now = 10;
  session.term = {
    buffer: { active: {
      length: 1,
      getLine: () => ({ translateToString: () => 'CACHED_READY' }),
    } },
    onWriteParsed(callback) {
      parsed = callback;
      return { dispose() { disposed = true; } };
    },
  };
  observer.callback([{ type: 'childList' }]);
  parsed();
  now = 262;
  assert.deepEqual(readTerminalMarkerBufferProbe('session-1', environment), {
    bufferDeltaMs: 10,
    observedAt: 10,
    scans: 1,
  });
  assert.deepEqual(disposeTerminalMarkerBufferProbe('session-1', environment), {
    bufferDeltaMs: 10,
    observedAt: 10,
    scans: 1,
  });
  assert.equal(observer.disconnected, true);
  assert.equal(disposed, true);
});

test('marker probe retains a caller-supplied 120s test lifetime without exceeding it', () => {
  let scheduledMs = null;
  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }
  const root = { _ctmState: { sessions: new Map() } };
  const environment = {
    root,
    document: { body: {}, getElementById: () => null },
    MutationObserver: FakeMutationObserver,
    setTimeout(_callback, delay) { scheduledMs = delay; return 1; },
    clearTimeout() {},
  };
  assert.equal(installTerminalMarkerBufferProbe({
    sessionId: 'long-restore', marker: 'CACHED_READY', lifetimeMs: 120_000,
  }, environment), true);
  assert.equal(scheduledMs, 120_000, 'the probe must not expire before the test budget');
  assert.deepEqual(disposeTerminalMarkerBufferProbe('long-restore', environment), {
    bufferDeltaMs: null, observedAt: null, scans: 0,
  });
});

// ---------------------------------------------------------------------------
// Pair-health probe at the first failed case of a spec file.
// Lives here because the CTM tests/ and tests-integration/ file-count ceilings are full.
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { recordPairHealthOnFailure, probePairHealth } = require('./rendering/helpers/terminal-helpers');


  function info(dir, status, file, title) {
  return { file, title, status, expectedStatus: 'passed', outputPath: (n) => path.join(dir, n) };
}
test('probe writes once per file, at the first failed case, with the case index', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-health-h-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = async () => ({ fakeMemda: { alive: false, pgidState: 'absent' }, ctm: { alive: true } });
  const opts = { getInfo: () => ({}), probe };
  const f = path.join(dir, 'x.spec.js');
  assert.equal(await recordPairHealthOnFailure(info(dir, 'passed', f, 'one'), opts), null);
  const first = await recordPairHealthOnFailure(info(dir, 'failed', f, 'two'), opts);
  assert.equal(first, path.join(dir, 'pair-health.json'));
  const doc = JSON.parse(fs.readFileSync(first, 'utf8'));
  assert.deepEqual({ ...doc, file: undefined }, { fakeMemda: { alive: false, pgidState: 'absent' }, ctm: { alive: true }, caseIndex: 2, title: 'two', file: undefined });
  fs.rmSync(first);
  assert.equal(await recordPairHealthOnFailure(info(dir, 'failed', f, 'three'), opts), null);
  assert.equal(fs.existsSync(first), false, 'second failure of the same file writes nothing');
});
test('probePairHealth reports dead when nothing answers', async () => {
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  const r = await probePairHealth({ port: 1, memdaPort: 2, fakeMemda: { pgid: 4242 } }, { fetchImpl, groupState: () => 'absent' });
  assert.deepEqual(r, { fakeMemda: { alive: false, pgidState: 'absent' }, ctm: { alive: false } });
});
}
