'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');
const { extractFunctionSource } = require('../tests/helpers/source-slice');

const root = path.join(__dirname, '..');
const budgetPath = path.join(root, 'public', 'js', 'main-thread-budget.js');
const indexPath = path.join(root, 'public', 'index.html');
const coordinatorPath = path.join(root, 'public', 'js', 'render-coordinator.js');
const streamViewPath = path.join(root, 'public', 'js', 'stream-view.js');
const dashboardSource = readDashboardClientSource(root);

function loadBudget(overrides = {}) {
  const context = {
    Promise,
    Date,
    performance: { now: () => 0 },
    navigator: {},
    setTimeout,
    ...overrides,
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(budgetPath, 'utf8'), context, { filename: budgetPath });
  return { api: context.CTMMainThreadBudget, context };
}

function chunkedWriteSource() {
  return extractFunctionSource(dashboardSource, 'chunkedWrite', { kind: 'function' }).text;
}

function chunkBudgetSource() {
  return [
    '_terminalRecentInputAgeMs', '_terminalClassifyChunkPayload',
    '_terminalUsesInteractiveChunkBudget', '_terminalChunkSizeForWrite',
  ].map(name => extractFunctionSource(dashboardSource, name, { kind: 'function' }).text).join('\n');
}

function terminalRenderStatsSource() {
  return extractFunctionSource(dashboardSource, '_terminalRenderStats', { kind: 'function' }).text;
}

function runTerminalRenderStats({ flag, length, charCodeAt = index => (index % 127) + 1 }) {
  let scannedChars = 0;
  const text = {
    length,
    charCodeAt(index) {
      scannedChars += 1;
      return charCodeAt(index);
    },
  };
  const context = {
    Math,
    window: { CTM_WRITE_TIME_BUDGET: flag },
    String: () => text,
  };
  context.globalThis = context;
  vm.runInNewContext(
    `${terminalRenderStatsSource()}\nthis.terminalRenderStats = _terminalRenderStats;`,
    context,
    { filename: indexPath },
  );
  const stats = context.terminalRenderStats(text);
  return { stats, scannedChars };
}

function expectedRepeatingChecksum(length) {
  const cycles = Math.floor(length / 127);
  const remainder = length % 127;
  return ((cycles * 8128) + ((remainder * (remainder + 1)) / 2)) >>> 0;
}

function runSynchronizedWrite({
  flag,
  inputPending = false,
  interactiveAfterChecks = Number.POSITIVE_INFINITY,
  chunkWorkMs = 9,
  useRealChunkClassification = false,
  keyAfterChunks = Number.POSITIVE_INFINITY,
}) {
  let nowMs = 0;
  let budgetYieldCount = 0;
  let legacyYieldCount = 0;
  let syncBalance = 0;
  let yieldedWhileSyncOpen = 0;
  let chunkSizeChecks = 0;
  let interactionChecks = 0;
  let interactiveSelections = 0;
  let agentClassificationChecks = 0;
  let payloadClassificationChecks = 0;
  let payloadCacheBuilds = 0;
  let recentInputChecks = 0;
  let composerChecks = 0;
  let bytesSinceBudgetYield = 0;
  let maxBytesBetweenBudgetYields = 0;
  let maxSyntheticSegmentMs = 0;
  let syntheticSegmentStartedAt = 0;
  const chunks = [];
  const context = {
    Promise,
    Math,
    Number,
    String,
    Date: useRealChunkClassification ? { now: () => 1000 } : Date,
    setTimeout,
    TERMINAL_BULK_CHUNK_SIZE: 8192,
    TERMINAL_INTERACTIVE_CHUNK_SIZE: 4096,
    TERMINAL_INTERACTIVE_CHUNK_INPUT_WINDOW_MS: 1500,
    TERMINAL_SYNC_FRAME_END: '\x1b[?2026l',
    window: { CTM_ACTIVATION_SEED_YIELD: '1', CTM_WRITE_TIME_BUDGET: flag },
    state: { activeTab: 'session-1' },
    createSliceBudget({ budgetMs }) {
      let startedAt = nowMs;
      return {
        start() {
          startedAt = nowMs;
          syntheticSegmentStartedAt = nowMs;
        },
        exceeded() { return nowMs - startedAt >= budgetMs; },
        shouldYield() { return nowMs - startedAt >= budgetMs || inputPending; },
        async yield() {
          budgetYieldCount += 1;
          if (syncBalance > 0) yieldedWhileSyncOpen += 1;
          maxBytesBetweenBudgetYields = Math.max(maxBytesBetweenBudgetYields, bytesSinceBudgetYield);
          maxSyntheticSegmentMs = Math.max(maxSyntheticSegmentMs, nowMs - startedAt);
          bytesSinceBudgetYield = 0;
          startedAt = nowMs;
          syntheticSegmentStartedAt = nowMs;
        },
      };
    },
    ctmInputPending: () => inputPending,
    async _yield() { legacyYieldCount += 1; },
    _terminalCoalesceInteractiveSynchronizedFrames(_session, value) { return value; },
    _ctmCodexNativePendingCompletionActive() { return false; },
    _terminalInputDraftPrimePendingCompletionFromCodexOutput() {},
    _codexNativeComposerStyleSemanticPromptBatch(_session, value) { return value; },
    _clientAgentTypeForSession() {
      agentClassificationChecks += 1;
      return 'codex';
    },
    _latestTerminalInputAt() {
      recentInputChecks += 1;
      return chunks.length >= keyAfterChunks ? 1000 : 0;
    },
    _terminalInputDraftHasContent() {
      composerChecks += 1;
      return chunks.length >= keyAfterChunks;
    },
    _codexNativeComposerPredictedActive() { return false; },
    _isCodexRedraw() {
      payloadClassificationChecks += 1;
      return false;
    },
    _isClaudeInteractiveTuiFrame() { return false; },
    _terminalClassifyChunkPayload() {
      payloadCacheBuilds += 1;
      return {};
    },
    _terminalUsesInteractiveChunkBudget() {
      interactionChecks += 1;
      const interactive = interactionChecks > interactiveAfterChecks;
      if (interactive) interactiveSelections += 1;
      return interactive;
    },
    _terminalChunkSizeForWrite() {
      chunkSizeChecks += 1;
      return context._terminalUsesInteractiveChunkBudget()
        ? context.TERMINAL_INTERACTIVE_CHUNK_SIZE
        : context.TERMINAL_BULK_CHUNK_SIZE;
    },
    _terminalWriteTracked() {
      throw new Error('large synchronized write must use the chunked path');
    },
    _isColdSeedSource() { return false; },
    _requestTerminalPaintNudge() {},
    _terminalRenderMarkDirty() {},
    _terminalRenderCheckFullyRendered() {},
    _beginTerminalFlushBatchLayout() {},
    _settleTerminalFlushBatchLayout() {},
    _terminalChunkEndPreservingSynchronizedFrameMarkers(value, offset, chunkSize) {
      return Math.min(value.length, offset + chunkSize);
    },
    async _terminalWriteTrackedAsync(_session, chunk) {
      chunks.push(chunk);
      bytesSinceBudgetYield += chunk.length;
      nowMs += chunkWorkMs;
      return 'complete';
    },
    _terminalRenderLedger() { return null; },
    _terminalSynchronizedFrameBalanceDelta(chunk) {
      const opens = (chunk.match(/\x1b\[\?2026h/g) || []).length;
      const closes = (chunk.match(/\x1b\[\?2026l/g) || []).length;
      syncBalance = Math.max(0, syncBalance + opens - closes);
      return opens - closes;
    },
    _terminalQueuedReplacementSynchronizedFrame() { return ''; },
    _terminalQueueHasOpenSynchronizedFrame() { return false; },
    _terminalHasCompleteSynchronizedFrame() { return false; },
    _scheduleTerminalWriterQueueFlush() {},
    _notifyTerminalWriterFlushCompletion() {},
  };
  context.globalThis = context;
  const realChunkBudget = useRealChunkClassification ? chunkBudgetSource() : '';
  vm.runInNewContext(
    `${realChunkBudget}\n${chunkedWriteSource()}\nthis.chunkedWrite = chunkedWrite;`,
    context,
    { filename: indexPath },
  );

  const data = '\x1b[?2026h' + 'x'.repeat(1024 * 1024) + '\x1b[?2026l';
  const session = {
    _id: 'session-1',
    term: {},
    writer: {
      _snapshotGen: 0,
      _syncFrameChunkingDepth: 0,
      queue: '',
      scheduled: false,
    },
  };
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('chunkedWrite did not settle')), 2_000);
    context.chunkedWrite(session, data, null, {
      source: 'live-output',
      onSettled() {
        clearTimeout(timeout);
        resolve({
          data,
          chunks,
          budgetYieldCount,
          legacyYieldCount,
          yieldedWhileSyncOpen,
          chunkSizeChecks,
          interactionChecks,
          interactiveSelections,
          agentClassificationChecks,
          payloadClassificationChecks,
          payloadCacheBuilds,
          recentInputChecks,
          composerChecks,
          maxBytesBetweenBudgetYields: Math.max(maxBytesBetweenBudgetYields, bytesSinceBudgetYield),
          maxSyntheticSegmentMs: Math.max(maxSyntheticSegmentMs, nowMs - syntheticSegmentStartedAt),
        });
      },
    });
  });
}

test('main-thread budget module exists and is loaded before render and stream modules', () => {
  assert.equal(fs.existsSync(budgetPath), true);
  const html = fs.readFileSync(indexPath, 'utf8');
  const budgetAt = html.indexOf('js/main-thread-budget.js');
  assert.ok(budgetAt >= 0);
  assert.ok(budgetAt < html.indexOf('js/render-coordinator.js'));
  assert.ok(budgetAt < html.indexOf('js/stream-view.js'));
});

test('ctmYield prefers scheduler.yield', async () => {
  let schedulerYields = 0;
  let timeoutCalls = 0;
  const { api } = loadBudget({
    scheduler: { yield: async () => { schedulerYields += 1; } },
    setTimeout() { timeoutCalls += 1; },
  });

  await api.ctmYield();

  assert.equal(schedulerYields, 1);
  assert.equal(timeoutCalls, 0);
});

test('ctmYield reuses one MessageChannel before falling back to setTimeout', async () => {
  let channelCount = 0;
  let timeoutCalls = 0;
  class FakeMessageChannel {
    constructor() {
      channelCount += 1;
      this.port1 = { onmessage: null };
      this.port2 = {
        postMessage: () => queueMicrotask(() => this.port1.onmessage()),
      };
    }
  }
  const { api } = loadBudget({
    MessageChannel: FakeMessageChannel,
    setTimeout() { timeoutCalls += 1; },
  });

  await api.ctmYield();
  await api.ctmYield();

  assert.equal(channelCount, 1);
  assert.equal(timeoutCalls, 0);

  let fallbackCalls = 0;
  const fallback = loadBudget({
    setTimeout(resolve, delay) {
      fallbackCalls += 1;
      assert.equal(delay, 0);
      queueMicrotask(resolve);
    },
  }).api;
  await fallback.ctmYield();
  assert.equal(fallbackCalls, 1);
});

test('ctmYield falls back to setTimeout when MessageChannel postMessage throws', async () => {
  let timeoutCalls = 0;
  class ThrowingMessageChannel {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = {
        postMessage() {
          throw new Error('port unavailable');
        },
      };
    }
  }
  const { api } = loadBudget({
    MessageChannel: ThrowingMessageChannel,
    setTimeout(resolve, delay) {
      timeoutCalls += 1;
      assert.equal(delay, 0);
      queueMicrotask(resolve);
    },
  });

  await api.ctmYield();

  assert.equal(timeoutCalls, 1);
});

test('ctmInputPending is safe and createSliceBudget resets after yielding', async () => {
  let now = 100;
  let pending = false;
  let yieldCount = 0;
  const scheduling = {
    isInputPending(options) {
      assert.equal(options.includeContinuous, false);
      return pending;
    },
  };
  const { api } = loadBudget({
    performance: { now: () => now },
    navigator: { scheduling },
    scheduler: { yield: async () => { yieldCount += 1; } },
  });
  const budget = api.createSliceBudget({ budgetMs: 8, now: () => now });
  budget.start();
  now = 107;
  assert.equal(budget.exceeded(), false);
  assert.equal(budget.shouldYield(), false);
  pending = true;
  assert.equal(budget.shouldYield(), true);
  pending = false;
  now = 108;
  assert.equal(budget.exceeded(), true);
  await budget.yield();
  assert.equal(yieldCount, 1);
  assert.equal(budget.exceeded(), false);

  scheduling.isInputPending = () => { throw new Error('unsupported'); };
  assert.equal(api.ctmInputPending(), false);
});

test('existing yield aliases delegate to the shared primitive', () => {
  const html = fs.readFileSync(indexPath, 'utf8');
  const coordinator = fs.readFileSync(coordinatorPath, 'utf8');
  const streamView = fs.readFileSync(streamViewPath, 'utf8');
  assert.match(html, /const _yield = \(\) => ctmYield\(\)/);
  assert.match(coordinator, /return mainThreadBudget\.ctmYield\(\)/);
  assert.doesNotMatch(coordinator, /new root\.MessageChannel|root\.scheduler\.yield/);
  assert.match(
    streamView,
    /function _conversationRenderYield\(\) \{\s*return typeof ctmYield === 'function' \? ctmYield\(\) : Promise\.resolve\(\);\s*\}/,
  );
});

test('a non-interactive 1MB open synchronized frame yields on the time budget', async () => {
  const result = await runSynchronizedWrite({ flag: '1' });

  assert.equal(result.chunks.join(''), result.data);
  assert.ok(result.chunks.length > 8);
  assert.ok(result.budgetYieldCount > 0);
  assert.ok(result.yieldedWhileSyncOpen > 0);
  assert.equal(result.legacyYieldCount, 0);
  assert.ok(result.chunkSizeChecks > 1);
  assert.ok(result.interactionChecks > 1);
  assert.equal(result.interactiveSelections, 0);
  assert.ok(
    result.maxBytesBetweenBudgetYields <= 32 * 1024,
    `yield gap was ${result.maxBytesBetweenBudgetYields} bytes`,
  );
  assert.ok(
    result.maxSyntheticSegmentMs <= 16,
    `synthetic segment was ${result.maxSyntheticSegmentMs}ms`,
  );
});

test('chunked writes re-evaluate interactive chunk sizing during a burst', async () => {
  const result = await runSynchronizedWrite({
    flag: '1',
    interactiveAfterChecks: 4,
    chunkWorkMs: 0,
  });

  assert.equal(result.chunks.join(''), result.data);
  assert.ok(result.chunks.some(chunk => chunk.length === 8192));
  assert.ok(result.chunks.some(chunk => chunk.length === 4096));
  assert.ok(result.interactiveSelections > 0);
  assert.ok(result.chunkSizeChecks > 4);
  assert.ok(result.legacyYieldCount > 0);
});

test('large writes classify immutable payload once while rechecking interaction state per chunk', async () => {
  const result = await runSynchronizedWrite({
    flag: '1',
    chunkWorkMs: 0,
    useRealChunkClassification: true,
    keyAfterChunks: 3,
  });

  assert.equal(result.chunks.join(''), result.data);
  assert.equal(result.agentClassificationChecks, 1);
  assert.equal(result.payloadClassificationChecks, 1);
  assert.equal(result.recentInputChecks, result.chunks.length + 1);
  assert.equal(result.composerChecks, result.chunks.length - 3);
  assert.ok(result.chunks.slice(0, 3).every(chunk => chunk.length === 8192));
  assert.ok(result.chunks.slice(3).some(chunk => chunk.length === 4096));
});

test('terminal render stats cap large checksum scans at 4KB and retain full length', () => {
  const length = 1024 * 1024;
  const first = runTerminalRenderStats({ flag: '1', length });
  const second = runTerminalRenderStats({ flag: '1', length });

  assert.equal(first.scannedChars, 4096);
  assert.equal(first.stats.chars, length);
  assert.equal(first.stats.sum, expectedRepeatingChecksum(4096));
  assert.equal(first.stats.sum, second.stats.sum);
  assert.equal(second.scannedChars, 4096);
});

test('CTM_WRITE_TIME_BUDGET=0 retains the full terminal render checksum scan', () => {
  const length = 1024 * 1024;
  const result = runTerminalRenderStats({ flag: '0', length });

  assert.equal(result.scannedChars, length);
  assert.equal(result.stats.chars, length);
  assert.equal(result.stats.sum, expectedRepeatingChecksum(length));
});

test('CTM_WRITE_TIME_BUDGET=0 restores the old open-frame yield gate', async () => {
  const result = await runSynchronizedWrite({ flag: '0', inputPending: true });

  assert.equal(result.chunks.join(''), result.data);
  assert.equal(result.budgetYieldCount, 0);
  assert.equal(result.legacyYieldCount, 0);
  assert.equal(result.chunkSizeChecks, 1);
  assert.equal(result.payloadCacheBuilds, 0);
});
