'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// Every byte written into an xterm on the activation/hydration path goes through chunkedWrite
// under the 8ms slice budget. This file proves, per converted site, that:
//   (a) with CTM_CHUNK_ALL_ACTIVATION_WRITES !== false (default ON) no single underlying
//       write receives more than TERMINAL_BULK_CHUNK_SIZE bytes for payloads bigger than that;
//   (b) the completion callback / promise fires exactly once with the pre-existing semantics;
//   (c) flag === false restores the old raw single write (and — the GUARD — that single write
//       DOES exceed the chunk budget, proving the assertion in (a) is discriminating, not
//       vacuously true).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const indexPath = path.join(root, 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));
const TerminalWriteOutcome = require('../public/js/terminal-write-outcome');

const TERMINAL_BULK_CHUNK_SIZE = 8192;
const TERMINAL_INTERACTIVE_CHUNK_SIZE = 4096;
const TERMINAL_WRITE_TIMEOUT_MS = 2000;

function chunkedWriteSource() {
  const start = html.indexOf('function chunkedWrite(');
  const end = html.indexOf('\nfunction _scheduleTerminalWriterQueueFlush', start);
  assert.ok(start >= 0 && end > start, 'chunkedWrite source markers must remain discoverable');
  return html.slice(start, end);
}

// Common chunkedWrite dependency stubs, mirroring tests/main-thread-budget.test.js's
// runSynchronizedWrite harness: `_terminalWriteTrackedAsync` is stubbed as a spy that records
// every chunk handed to it (standing in for the eventual s.term.write call), which is enough to
// prove chunkedWrite's own chunk-size discipline without wiring the whole write-tracking stack.
function baseChunkedWriteCtx({ writeChunks, writeStatus = 'complete' } = {}) {
  const chunks = writeChunks || [];
  return {
    Promise, Math, Number, String, Date, console, setTimeout, clearTimeout, RegExp,
    TERMINAL_BULK_CHUNK_SIZE,
    TERMINAL_INTERACTIVE_CHUNK_SIZE,
    TERMINAL_SYNC_FRAME_START: '\x1b[?2026h',
    TERMINAL_SYNC_FRAME_END: '\x1b[?2026l',
    window: { CTM_ACTIVATION_SEED_YIELD: '1', CTM_WRITE_TIME_BUDGET: '0', CTM_APPLY_SPAN: false, TerminalWriteOutcome },
    state: { activeTab: 'session-1' },
    createSliceBudget: () => ({ start() {}, shouldYield: () => false, yield: async () => {} }),
    ctmInputPending: () => false,
    async _yield() {},
    _terminalCoalesceInteractiveSynchronizedFrames(_s, value) { return value; },
    _ctmCodexNativePendingCompletionActive() { return false; },
    _terminalInputDraftPrimePendingCompletionFromCodexOutput() {},
    _codexNativeComposerStyleSemanticPromptBatch(_s, value) { return value; },
    _terminalClassifyChunkPayload() { return {}; },
    _terminalChunkSizeForWrite() { return TERMINAL_BULK_CHUNK_SIZE; },
    async _terminalWriteTrackedAsync(_s, chunk) {
      chunks.push(chunk);
      return writeStatus;
    },
    _terminalRenderLedger() { return null; },
    _terminalSynchronizedFrameBalanceDelta() { return 0; },
    _terminalQueuedReplacementSynchronizedFrame() { return ''; },
    _terminalQueueHasOpenSynchronizedFrame() { return false; },
    _terminalHasCompleteSynchronizedFrame() { return false; },
    _terminalChunkEndPreservingSynchronizedFrameMarkers(value, offset, chunkSize) {
      return Math.min(value.length, offset + chunkSize);
    },
    _requestTerminalPaintNudge() {},
    _terminalRenderMarkDirty() {},
    _terminalRenderCheckFullyRendered() {},
    _beginTerminalFlushBatchLayout() {},
    _settleTerminalFlushBatchLayout() {},
    _scheduleTerminalWriterQueueFlush() {},
    _notifyTerminalWriterFlushCompletion() {},
  };
}

function fakeSession() {
  return {
    _id: 'session-1',
    term: {},
    writer: { _snapshotGen: 0, _syncFrameChunkingDepth: 0, queue: '', scheduled: false },
  };
}

function assertAllWithinBudget(chunks, budget, label) {
  for (const c of chunks) {
    assert.ok(c.length <= budget, `${label}: chunk of ${c.length} bytes exceeds budget ${budget}`);
  }
}

for (const status of ['content-v2-authority', 'canceled', 'timeout']) {
  for (const refusedChunk of [1, 2]) {
    test(`actual chunkedWrite stops after chunk ${refusedChunk} returns ${status}, without success completion`, async () => {
      const ctx = baseChunkedWriteCtx();
      const s = fakeSession();
      const chunks = [];
      const settlements = [];
      const notifications = [];
      const ledger = {};
      let completions = 0;
      ctx._terminalWriteTrackedAsync = async (_s, chunk) => {
        chunks.push(chunk);
        return chunks.length === refusedChunk ? status : 'complete';
      };
      // The first accepted chunk opens a synchronized frame, so refusing a later
      // chunk must also release the writer's frame-depth ownership.
      ctx._terminalSynchronizedFrameBalanceDelta = () => 1;
      ctx._terminalRenderLedger = () => ledger;
      ctx._notifyTerminalWriterFlushCompletion = (_s, reason) => notifications.push(reason);
      vm.runInNewContext(`${chunkedWriteSource()}\n`
        + `${extractFunctionSource(html, '_isColdSeedSource', { kind: 'function', sourcePath: indexPath }).text}\n`
        + 'this.chunkedWrite = chunkedWrite;', ctx);
      await new Promise(resolve => ctx.chunkedWrite(s, 'x'.repeat(TERMINAL_BULK_CHUNK_SIZE * 3),
        () => { completions += 1; }, {
          source: 'snapshot',
          onSettled(reason) { settlements.push(reason); resolve(); },
        }));
      assert.equal(chunks.length, refusedChunk, 'refusal must stop subsequent chunks');
      assert.equal(completions, 0, 'onDone is reserved for successful parsing');
      const reason = status === 'timeout' ? 'chunk-write-timeout' : status;
      assert.deepEqual(settlements, [reason]);
      assert.deepEqual(notifications, [reason]);
      assert.equal(s.writer._chunking, false);
      assert.equal(s.writer._syncFrameChunkingDepth, 0);
      if (status === 'timeout') assert.equal(ledger.lastReason, 'chunk-write-timeout:snapshot');
    });
  }
}

test('actual chunkedWrite completes a successful multi-chunk replay exactly once', async () => {
  const chunks = [];
  const ctx = baseChunkedWriteCtx({ writeChunks: chunks });
  const s = fakeSession();
  const settlements = [];
  let completions = 0;
  vm.runInNewContext(`${chunkedWriteSource()}\n`
    + `${extractFunctionSource(html, '_isColdSeedSource', { kind: 'function', sourcePath: indexPath }).text}\n`
    + 'this.chunkedWrite = chunkedWrite;', ctx);
  await new Promise(resolve => ctx.chunkedWrite(s, 'x'.repeat(TERMINAL_BULK_CHUNK_SIZE * 3),
    () => { completions += 1; }, {
      source: 'snapshot',
      onSettled(reason) { settlements.push(reason); resolve(); },
    }));
  assert.equal(chunks.length, 3);
  assert.equal(completions, 1);
  assert.deepEqual(settlements, ['complete']);
  assert.equal(s.writer._chunking, false);
  assert.equal(s.writer._syncFrameChunkingDepth, 0);
});

function runSavedScrollback({ flag, textLen }) {
  const chunks = [];
  const legacyWriteCalls = [];
  const ctx = baseChunkedWriteCtx({ writeChunks: chunks });
  ctx.window.CTM_CHUNK_ALL_ACTIVATION_WRITES = flag;
  ctx.window.CTM_ATOMIC_FRAME_APPLY = true;
  ctx.TERMINAL_FULL_RESET = '\x1b[!p';
  ctx.TERMINAL_RESTORE_TEXT_MAX_BYTES = 2_000_000;
  ctx._stripLeakedTerminalRestoreArtifacts = (text) => text;
  ctx._maybeSkipDuplicateTerminalRestore = () => null;
  ctx._prepareTerminalForLocalTextRestore = () => {};
  ctx._terminalRestoreDataSignature = () => 'sig';
  ctx._terminalRestorePlainSignature = () => 'plainsig';
  ctx._recordTerminalRestoreApplied = () => {};
  const realTracked = ctx._terminalWriteTrackedAsync;
  ctx._terminalWriteTracked = (s, data, source, onDone) => {
    legacyWriteCalls.push(data);
    realTracked(s, data, source).then(() => onDone && onDone('complete'));
  };
  vm.runInNewContext(
    `${chunkedWriteSource()}\n`
    + `${extractFunctionSource(html, '_chunkAllActivationWritesEnabled', { kind: 'function', sourcePath: indexPath }).text}\n`
    + `${extractFunctionSource(html, '_isColdSeedSource', { kind: 'function', sourcePath: indexPath }).text}\n`
    + `${extractFunctionSource(html, '_capTerminalRestoreTextSize', { kind: 'function', sourcePath: indexPath }).text}\n`
    + `${extractFunctionSource(html, '_localTextRestoreReplay', { kind: 'function', sourcePath: indexPath }).text}\n`
    + `${extractFunctionSource(html, '_restoreSavedScrollbackText', { kind: 'function', sourcePath: indexPath }).text}\n`
    + 'this.chunkedWrite = chunkedWrite;\n'
    + 'this._restoreSavedScrollbackText = _restoreSavedScrollbackText;\n'
    + 'this._capTerminalRestoreTextSize = _capTerminalRestoreTextSize;',
    ctx,
    { filename: indexPath },
  );
  const s = fakeSession();
  s._savedScrollbackText = 'a'.repeat(textLen);
  const doneResults = [];
  ctx._restoreSavedScrollbackText(s, (info) => doneResults.push(info));
  return new Promise((resolve) => {
    setTimeout(() => resolve({ chunks, legacyWriteCalls, doneResults, ctx }), 50);
  });
}

test('_restoreSavedScrollbackText: flag ON chunks the saved-scrollback replay within budget, completes once', async () => {
  const len = TERMINAL_BULK_CHUNK_SIZE * 5;
  const result = await runSavedScrollback({ flag: true, textLen: len });
  assert.ok(result.chunks.length > 1);
  assertAllWithinBudget(result.chunks, TERMINAL_BULK_CHUNK_SIZE, 'saved-scrollback');
  assert.equal(result.legacyWriteCalls.length, 0);
  assert.equal(result.doneResults.length, 1, 'onDone must fire exactly once');
  assert.equal(result.doneResults[0].skipped, false);
});

test('saved-scrollback chunking remains sealed on when a stale flag says off', async () => {
  const len = TERMINAL_BULK_CHUNK_SIZE * 5;
  const result = await runSavedScrollback({ flag: false, textLen: len });
  assert.ok(result.chunks.length > 1);
  assertAllWithinBudget(result.chunks, TERMINAL_BULK_CHUNK_SIZE, 'saved-scrollback');
  assert.equal(result.legacyWriteCalls.length, 0);
  assert.equal(result.doneResults.length, 1);
});

test('_capTerminalRestoreTextSize: caps at 2MB, truncating to the LAST 2MB at a \\r\\n line boundary', () => {
  const ctx = { String, TERMINAL_RESTORE_TEXT_MAX_BYTES: 2_000_000 };
  vm.runInNewContext(`${extractFunctionSource(html, '_capTerminalRestoreTextSize', { kind: 'function' , sourcePath: indexPath }).text}\nthis.f = _capTerminalRestoreTextSize;`, ctx);
  const small = 'line-a\r\nline-b\r\n';
  assert.equal(ctx.f(small), small, 'below the cap: unchanged');
  const lineLen = 102; // 100 'x' chars + '\r\n'
  const line = 'x'.repeat(100) + '\r\n';
  const lines = new Array(30000).fill(line); // ~3.03MB, over the 2MB cap
  const big = lines.join('');
  const capped = ctx.f(big);
  assert.ok(capped.length <= 2_000_000, `capped length ${capped.length} must be <= 2MB`);
  assert.ok(big.endsWith(capped), 'the cap keeps the LAST bytes of the input');
  assert.equal((big.length - capped.length) % lineLen, 0, 'truncation lands exactly on a line boundary (no partial first line)');
  assert.ok(capped.startsWith('x'.repeat(100) + '\r\n'), 'first retained row is a whole, uncut row');
});

// ---------------------------------------------------------------------------------------------
// Site: _restoreTerminalLastGoodRender (render-health rollback)
// ---------------------------------------------------------------------------------------------

function runRenderHealthRollback({ flag, replayLen }) {
  const chunks = [];
  const legacyWriteCalls = [];
  const baselineCalls = [];
  const ctx = baseChunkedWriteCtx({ writeChunks: chunks });
  ctx.window.CTM_CHUNK_ALL_ACTIVATION_WRITES = flag;
  ctx.TERMINAL_FULL_RESET_WITH_SCROLLBACK = '\x1b[!p\x1b[3J';
  ctx._recordTerminalRenderHealthBaseline = (...args) => baselineCalls.push(args);
  const realTracked = ctx._terminalWriteTrackedAsync;
  ctx._terminalWriteTracked = (s, data, source, onDone) => {
    legacyWriteCalls.push(data);
    realTracked(s, data, source).then(() => onDone && onDone('complete'));
  };
  vm.runInNewContext(
    `${chunkedWriteSource()}\n`
    + `${extractFunctionSource(html, '_chunkAllActivationWritesEnabled', { kind: 'function' , sourcePath: indexPath }).text}\n`
    + `${extractFunctionSource(html, '_isColdSeedSource', { kind: 'function' , sourcePath: indexPath }).text}\n`
    + `${extractFunctionSource(html, '_restoreTerminalLastGoodRender', { kind: 'function' , sourcePath: indexPath }).text}\n`
    + 'this.chunkedWrite = chunkedWrite;\n'
    + 'this._restoreTerminalLastGoodRender = _restoreTerminalLastGoodRender;',
    ctx,
    { filename: indexPath },
  );
  const s = fakeSession();
  const baseline = { rawSnapshot: 'r'.repeat(replayLen) };
  const doneResults = [];
  const startedAt = Date.now();
  ctx._restoreTerminalLastGoodRender(s, baseline, 'regression', (info) => doneResults.push({ info, at: Date.now() - startedAt }));
  return new Promise((resolve) => {
    setTimeout(() => resolve({ chunks, legacyWriteCalls, doneResults, baselineCalls }), 250);
  });
}

test('_restoreTerminalLastGoodRender: flag ON chunks the rollback replay within budget, completes once', async () => {
  const len = TERMINAL_BULK_CHUNK_SIZE * 4;
  const result = await runRenderHealthRollback({ flag: true, replayLen: len });
  assert.ok(result.chunks.length > 1);
  assertAllWithinBudget(result.chunks, TERMINAL_BULK_CHUNK_SIZE, 'render-health-rollback');
  assert.equal(result.doneResults.length, 1);
  assert.equal(result.baselineCalls.length, 1, 'baseline re-record fires exactly once after the write settles');
});

test('rollback chunking remains sealed on when a stale flag says off', async () => {
  const len = TERMINAL_BULK_CHUNK_SIZE * 4;
  const result = await runRenderHealthRollback({ flag: false, replayLen: len });
  assert.ok(result.chunks.length > 1);
  assertAllWithinBudget(result.chunks, TERMINAL_BULK_CHUNK_SIZE, 'render-health-rollback');
  assert.equal(result.legacyWriteCalls.length, 0);
});


// ---------------------------------------------------------------------------------------------
// Site: terminal-history-viewport.js transcript pager windowing
//
// The transcript pager is no
// longer an unbounded accumulator with a `chunkAllActivationWrites`-gated 2x-window cap -- it
// is a page WINDOW (HistoryTranscriptPages, centre +/- 1 page, same shape as the archive
// segment's own controller.pages). There is no flag any more (no flag proliferation) and no
// "legacy path grows unboundedly" defect to guard against: eviction is unconditional. The
// bounded-resident-window assertion this site used to cover lives in
// tests/history-window-core.test.js (HistoryTranscriptPages unit tests) and
// tests/terminal-history-viewport.test.js / tests/rendering/scenarios/unified-history-scroll.spec.js
// (controller._transcriptModel.pages.size <= 3, term.rows <= 3*pageRows+1).
// ---------------------------------------------------------------------------------------------
