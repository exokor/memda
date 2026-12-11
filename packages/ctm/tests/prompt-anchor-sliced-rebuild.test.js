'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const { extractFunctionSource } = require('./helpers/source-slice');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));

function functionSourceFrom(name) {
  return extractFunctionSource(html, name).text;
}

const activeRuntimes = [];
test.afterEach(() => {
  for (const runtime of activeRuntimes.splice(0)) runtime.invalidate();
});

function createRootRuntimeFixture() {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const owner = {
    authenticated: true,
    source: 'microsoft-owner-session',
    isLoopback: false,
    principal: { kind: 'owner' },
    ownerSessionId: 'prompt-anchor-fixture-owner',
    ownerGeneration: 1,
  };
  const fetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-anchor-fixture', identity: { instanceId: 'prompt-anchor-fixture' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const window = {
    location: { origin: 'https://prompt-anchor-fixture.example' },
    crypto: webcrypto,
    localStorage: storage,
    clearTimeout,
    console,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    desktopAccess: {
      prepareDesktopAccess: async () => ({ mode: 'owner' }),
      getRawFetch: () => fetch,
      isMutationBlocked: () => false,
    },
    scopeApi: PrivateStateScope,
  });
  activeRuntimes.push(runtime);
  return { runtime, window };
}

async function createHarness({ writerActive = false } = {}) {
  const idleTasks = [];
  const browserTasks = [];
  const deferredTasks = [];
  const disposed = [];
  const published = [];
  let budgetChecks = 0;
  let budgetStarts = 0;
  const previews = ['first', 'second'];
  const lines = [
    '> first',
    'answer',
    'answer',
    '> second',
    'tail',
    'tail',
  ];
  const buffer = {
    baseY: 0,
    viewportY: 0,
    cursorY: 0,
    get length() {
      return lines.length;
    },
    getLine(index) {
      return {
        translateToString() {
          return lines[index];
        },
      };
    },
  };
  const session = {
    _id: 's1',
    _terminalMutationSeq: 1,
    term: {
      cols: 80,
      buffer: { active: buffer },
      registerMarker(offset) {
        const marker = {
          line: offset,
          isDisposed: false,
          onDispose() {},
          dispose() {
            marker.isDisposed = true;
            disposed.push(marker.line);
          },
        };
        return marker;
      },
    },
    writer: {},
    _promptAnchors: {
      entries: [],
      generation: 0,
      invalid: true,
      scanComplete: false,
    },
  };
  const sessions = new Map([['s1', session]]);
  const fixture = createRootRuntimeFixture();
  const socket = {};
  const wakeState = { stage: 'active' };
  const state = {
    sessions,
    ws: socket,
    _wakeState: wakeState,
    _wakeIdleGeneration: 0,
    _wakeIdleTasks: [],
    _wakeIdleDrainScheduled: false,
  };
  fixture.window._ws = socket;
  const lease = await fixture.runtime.prepare();
  const wakeLifetime = fixture.runtime.createWakeLifetime(state, () => state.ws);
  assert.ok(wakeLifetime.capture(wakeState, lease, socket), 'fixture owns a prepared root wake');
  fixture.window.PromptAnchorCore = {
    resolvePromptAnchors(_previews, markers) {
      return markers.map((_, markerIdx) => ({ markerIdx, previewIdx: markerIdx }));
    },
  };

  const context = {
    WeakMap,
    Set,
    Math,
    Number,
    String,
    window: fixture.window,
    state,
    _rootPrivateRuntime: fixture.runtime,
    _rootWakeLifetime: wakeLifetime,
    WAKE_IDLE_SLICE_MS: 8,
    AwayWakeClient: { STAGES: { STATUS: 'status' } },
    _requestWakeIdleCallback(callback) { idleTasks.push(callback); },
    _flushDeferredCodexComposerMaintenance() {},
    performance: { now: () => 0 },
    _ctmCodexScanBoundsEnabled: () => true,
    _promptAnchorPreviews: () => previews.slice(),
    _promptAnchorResolutionSignature: values => values.join('|'),
    _clientAgentTypeForSession: () => 'codex',
    _isTerminalPromptLine: (_agent, text) => text.startsWith('>'),
    _terminalPromptMarkerRequiresNeedle: () => false,
    _terminalWriteOrSyncActive: () => writerActive,
    createSliceBudget() {
      budgetStarts += 1;
      let checks = 0;
      return {
        start() {},
        shouldYield() {
          budgetChecks += 1;
          checks += 1;
          return checks >= 2;
        },
      };
    },
    ctmYield() {
      return new Promise(resolve => browserTasks.push(resolve));
    },
    setTimeout(task) {
      deferredTasks.push(task);
      return deferredTasks.length;
    },
    clearTimeout() {},
    requestAnimationFrame() {
      throw new Error('bounded anchor rebuild must not use bare rAF');
    },
    _syncPromptLinesFromAnchorRegistry(_id, current) {
      published.push(current._promptAnchors);
    },
    _disposePromptAnchorRegistry(registry) {
      for (const entry of registry?.entries || []) entry.marker?.dispose();
    },
    _updateTerminalCurrentPromptChip() {},
    _rerenderOpenPromptNavList() {},
  };
  vm.createContext(context);
  vm.runInContext(
    functionSourceFrom('_clearAwayWakeState') + '\n' +
    functionSourceFrom('_scheduleWakeIdleDrain') + '\n' +
      functionSourceFrom('_queueWakeIdleTask') + '\n' +
      [
        'const _promptAnchorBufferIdentities = new WeakMap();',
        'let _promptAnchorBufferIdentitySeq = 0;',
        'let _promptAnchorSliceOwnerSeq = 0;',
        'const PROMPT_ANCHOR_ACTIVE_RETRY_MS = 25;',
      ].join('\n') + '\n' + [
        '_promptAnchorBufferIdentity',
        '_promptAnchorRebuildKey',
        '_promptAnchorSliceOwnerBelongs',
        '_promptAnchorSliceOwnerCurrent',
        '_claimPromptAnchorSliceOwner',
        '_restartPromptAnchorAfterWakeQueueClear',
        '_enqueuePromptAnchorRebuildSlice',
        '_queuePromptAnchorRebuildSlice',
        '_yieldPromptAnchorRebuildSlice',
        '_deferPromptAnchorRebuildSlice',
        '_cancelPromptAnchorRebuild',
        '_restartStalePromptAnchorRebuild',
        '_publishPromptAnchorRegistry',
        '_runPromptAnchorRebuildSlice',
        '_schedulePromptAnchorRebuild',
        '_trackPromptAnchorMarker',
        '_registerPromptAnchorMarker',
      ].map(functionSourceFrom).join('\n') +
      '\nthis.api = {' +
      '_clearAwayWakeState,' +
      '_schedulePromptAnchorRebuild,' +
      '_promptAnchorRebuildKey' +
      '};',
    context,
    { filename: indexPath },
  );
  return {
    api: context.api,
    context,
    state,
    lease,
    wakeLifetime,
    session,
    buffer,
    lines,
    previews,
    idleTasks,
    browserTasks,
    deferredTasks,
    disposed,
    published,
    budgetChecks: () => budgetChecks,
    budgetStarts: () => budgetStarts,
    clearWakeQueue() {
      wakeLifetime.clearIdleTasks();
    },
  };
}

async function drainOne(harness) {
  const drain = harness.idleTasks.shift();
  assert.ok(drain, 'expected a queued wake-idle drain');
  await drain({ didTimeout: true, timeRemaining: () => 50 });
}

async function drainWakeTurn(harness, max = 100) {
  let count = 0;
  if (harness.idleTasks.length) {
    await drainOne(harness);
    count = 1;
  }
  assert.ok(count < max, 'anchor rebuild failed to settle');
  return count;
}

async function runBrowserTask(harness) {
  const task = harness.browserTasks.shift();
  assert.ok(task, 'expected a queued browser yield');
  task();
  await Promise.resolve();
  await Promise.resolve();
}

async function drainAll(harness, max = 100) {
  let count = 0;
  while (harness.idleTasks.length || harness.browserTasks.length) {
    if (harness.idleTasks.length) {
      await drainOne(harness);
    } else {
      await runBrowserTask(harness);
    }
    count += 1;
    assert.ok(count < max, 'anchor rebuild failed to settle');
  }
}

function runDeferred(harness) {
  const task = harness.deferredTasks.shift();
  assert.ok(task, 'expected a deferred wake-idle requeue');
  task();
}

test('two over-budget anchor slices cannot execute in one wake-idle drain turn', async () => {
  const harness = await createHarness();
  harness.api._schedulePromptAnchorRebuild('s1', 'unit');

  assert.equal(harness.idleTasks.length, 1);
  assert.equal(await drainWakeTurn(harness), 1);
  assert.equal(harness.published.length, 0, 'partial scans must not publish');
  assert.equal(harness.idleTasks.length, 0, 'continuation must leave the current idle drain');
  assert.equal(harness.browserTasks.length, 1, 'continuation must schedule a browser yield');

  await runBrowserTask(harness);
  assert.equal(harness.idleTasks.length, 1, 'yield completion must preserve wake-idle gating');
  assert.equal(await drainWakeTurn(harness), 1);
  assert.ok(harness.budgetStarts() >= 2, 'a second bounded slice must run in a later drain turn');

  await drainAll(harness);
  assert.equal(harness.published.length, 1);
  assert.equal(harness.session._promptAnchors.entries.length, 2);
  assert.ok(harness.budgetChecks() >= 3);
});

test('completed anchor rebuild key is reused without another scrollback scan', async () => {
  const harness = await createHarness();
  harness.api._schedulePromptAnchorRebuild('s1', 'initial');
  await drainAll(harness);
  const published = harness.published.length;

  assert.equal(harness.api._schedulePromptAnchorRebuild('s1', 'same-key'), true);
  assert.equal(harness.idleTasks.length, 0);
  assert.equal(harness.published.length, published);
});

test('anchor rebuild cancels stale slices and publishes only the replacement key', async () => {
  const harness = await createHarness();
  const originalKey = harness.api._promptAnchorRebuildKey(
    's1',
    harness.session,
    harness.previews,
  );
  harness.api._schedulePromptAnchorRebuild('s1', 'initial');
  await drainOne(harness);

  harness.lines.push('> third');
  harness.previews.push('third');
  harness.session._terminalMutationSeq += 1;
  const replacementKey = harness.api._promptAnchorRebuildKey(
    's1',
    harness.session,
    harness.previews,
  );
  assert.notEqual(replacementKey, originalKey);

  await drainAll(harness);
  assert.equal(harness.published.length, 1);
  assert.equal(harness.session._promptAnchors.resolvedSig, 'first|second|third');
  assert.equal(harness.session._promptAnchors.entries.length, 3);
});

test('anchor key covers buffer identity, length, cols, baseY, mutation, and previews', async () => {
  const harness = await createHarness();
  const key = () => harness.api._promptAnchorRebuildKey(
    's1',
    harness.session,
    harness.previews,
  );
  const original = key();

  harness.session.term.cols += 1;
  assert.notEqual(key(), original);
  harness.session.term.cols -= 1;
  harness.buffer.baseY += 1;
  assert.notEqual(key(), original);
  harness.buffer.baseY -= 1;
  harness.lines.push('tail');
  assert.notEqual(key(), original);
  harness.lines.pop();
  harness.session._terminalMutationSeq += 1;
  assert.notEqual(key(), original);
  harness.session._terminalMutationSeq -= 1;
  harness.previews.push('third');
  assert.notEqual(key(), original);

  const oldBuffer = harness.session.term.buffer.active;
  harness.session.term.buffer.active = {
    ...oldBuffer,
    get length() { return harness.lines.length; },
  };
  assert.notEqual(key(), original);
});

test('anchor slices defer while writer or state-sync work is active', async () => {
  const harness = await createHarness({ writerActive: true });
  harness.api._schedulePromptAnchorRebuild('s1', 'busy');
  await drainOne(harness);
  assert.equal(harness.published.length, 0);
  assert.equal(harness.idleTasks.length, 0, 'busy scans must not hot-loop in the idle queue');
  assert.equal(harness.deferredTasks.length, 1);

  harness.context._terminalWriteOrSyncActive = () => false;
  harness.session._stateSyncFrameApplyPending = true;
  runDeferred(harness);
  await drainOne(harness);
  assert.equal(harness.published.length, 0);
  assert.equal(harness.idleTasks.length, 0);
  assert.equal(harness.deferredTasks.length, 1);

  harness.session._stateSyncFrameApplyPending = false;
  runDeferred(harness);
  await drainAll(harness);
  assert.equal(harness.published.length, 1);
});

test('wake queue clears restart a mid-scan anchor rebuild without an external scheduler', async () => {
  for (const clearPath of ['abort-away-wake', 'begin-away-wake']) {
    const harness = await createHarness();
    harness.api._schedulePromptAnchorRebuild('s1', clearPath);
    assert.equal(await drainWakeTurn(harness), 1);
    assert.equal(harness.published.length, 0);
    await runBrowserTask(harness);
    assert.equal(harness.idleTasks.length, 1, 'the bounded continuation must reach wake-idle');
    const interruptedScan = harness.session._promptAnchorRebuildState;
    assert.ok(interruptedScan.line > 0);

    harness.clearWakeQueue();
    assert.equal(harness.state._wakeIdleTasks.length, 0);
    assert.equal(harness.state._wakeIdleDrainScheduled, false);
    assert.equal(interruptedScan.cancelled, true);
    assert.equal(interruptedScan.buf, null);
    assert.equal(interruptedScan.markers.length, 0);
    assert.equal(interruptedScan.claims.length, 0);
    assert.equal(harness.state._wakeIdleTasks.length, 0, 'clear must not synchronously queue the restarted slice');
    assert.equal(harness.browserTasks.length, 1, `${clearPath} must schedule a fresh browser task`);

    await runBrowserTask(harness);
    assert.equal(harness.state._wakeIdleTasks.length, 1, `${clearPath} must re-enter through wake-idle gating`);
    assert.equal(harness.state._wakeIdleDrainScheduled, true);
    await drainAll(harness);
    assert.equal(harness.published.length, 1);
    assert.equal(harness.session._promptAnchors.entries.length, 2);
  }
});

test('CTM_CODEX_SCAN_BOUNDS=0 retains the legacy rAF rebuild path', () => {
  const scheduleSource = functionSourceFrom('_schedulePromptAnchorRebuild');
  const boundedSource = [
    functionSourceFrom('_enqueuePromptAnchorRebuildSlice'),
    functionSourceFrom('_yieldPromptAnchorRebuildSlice'),
  ].join('\n');
  assert.match(scheduleSource, /if \(!_ctmCodexScanBoundsEnabled\(\)\)[\s\S]*requestAnimationFrame/);
  assert.match(boundedSource, /_queueWakeIdleTask/);
  assert.match(boundedSource, /\bctmYield\(\)/);
});

test('actual abort and begin clear dependency advance wake queue ownership generation', async () => {
  const harness = await createHarness();
  const { context, wakeLifetime, lease, state } = harness;
  const cleared = [];
  const task = () => {};
  task._ctmOnWakeIdleQueueClear = () => cleared.push('abort');
  const originalOwner = wakeLifetime.currentOwner();
  assert.ok(originalOwner);
  assert.equal(wakeLifetime.queueTask(task, originalOwner), true);
  const initialGeneration = state._wakeIdleGeneration;
  assert.equal(harness.api._clearAwayWakeState(), true);
  assert.equal(state._wakeIdleGeneration, initialGeneration + 1);
  assert.deepEqual(cleared, ['abort']);
  assert.equal(wakeLifetime.isCurrent(originalOwner), false);

  const beginWakeState = { stage: 'active' };
  state._wakeState = beginWakeState;
  const beginOwner = wakeLifetime.capture(beginWakeState, lease, state.ws);
  const beginTask = () => {};
  beginTask._ctmOnWakeIdleQueueClear = () => cleared.push('begin');
  assert.equal(wakeLifetime.queueTask(beginTask, beginOwner), true);
  const beforeBeginClear = state._wakeIdleGeneration;
  const begin = functionSourceFrom('_beginAwayWake');
  assert.match(begin, /_rootWakeLifetime\?\.clearIdleTasks\(\)/);
  wakeLifetime.clearIdleTasks();
  assert.equal(state._wakeIdleGeneration, beforeBeginClear + 1);
  assert.deepEqual(cleared, ['abort', 'begin']);
});
