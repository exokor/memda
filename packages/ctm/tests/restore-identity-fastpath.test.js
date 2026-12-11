'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// _restoreSnapshotDataImpl must compute a cheap payload identity (byte length + first/
// last 4 KiB FNV + server-stamped seq) BEFORE the full restoreSig (FNV over the whole
// payload) / plainSig (7 regex passes + split/map) chain, and skip via that identity
// ONLY when it could not have produced a result _maybeSkipDuplicateTerminalRestore
// wouldn't also have reached (same source fidelity, mutationSeq unchanged, visible-
// buffer match). This file proves:
//   (a) an identical repeat restore skips via the identity fast path with ZERO calls to
//       _terminalRestoreDataSignature/_terminalRestorePlainSignature.
//   (b) a payload that differs in a way the cheap identity actually samples (length,
//       head, or tail) falls through to the full signature path.
//   (c) a payload built to collide on bytes/head/tail/seq is NOT constructible in a
//       realistic scenario without also holding seq constant; with seq held constant
//       (worst case) the identity WOULD wrongly match -- documented explicitly, and the
//       companion assertion proves that varying seq (what any real server does on a
//       real content change) reliably defeats the collision.
//   (d) CTM_RESTORE_IDENTITY_FASTPATH === false restores today's order (full signatures
//       computed unconditionally, no identity fast path taken).
//   GUARD: with the fast path forced off (the same toggle as (d)), test (a)'s own
//       assertion (zero signature calls on the second identical restore) FAILS -- proving
//       the assertion is discriminating, not vacuously true.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { resolveRestoreSeedEffectiveGrid } = require('../lib/restore-terminal-dims');

test('main attach directory preparation uses the existing required resolver mode and rejects malformed basename responses', async () => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const calls = [];
  let result = { projectDirectoryNames: ['.hidden', 'project', 'link-name'] };
  const reads = createMainTranscriptReads({ getDbPath: () => '/db', getHomeDir: () => '/home', getResolveTimeoutMs: () => 3456,
    runReadPoolOp: async (...args) => { calls.push(args); if (result instanceof Error) throw result; return result; } });
  assert.equal(calls.length, 0);
  assert.deepEqual(await reads.listClaudeProjectDirectoryNames(), result.projectDirectoryNames);
  assert.deepEqual(calls[0], ['resolveSessionFiles', { dbPath: '/db', homeDir: '/home', listClaudeProjectDirectoryNames: true },
    { timeoutMs: 3456, heavy: true }]);
  result = { projectDirectoryNames: [] };
  assert.deepEqual(await reads.listClaudeProjectDirectoryNames(), []);
  for (const bad of [null, {}, new Error('worker unavailable'), { projectDirectoryNames: null },
    ...[['duplicate', 'duplicate'], ['.'], ['..'], ['with\0nul'], ['../escape'], ['/absolute'], [false]]
      .map((projectDirectoryNames) => ({ projectDirectoryNames }))]) {
    result = bad;
    await assert.rejects(reads.listClaudeProjectDirectoryNames(), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  }
});

test('mapping reporter failure emits a stable diagnostic without replacing original durability rejection or private paths', async (t) => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const session = { _providerId: 'codex', _claudeSessionId: 'agent', cmd: 'codex', cwd: '/work' };
  const durability = new Error('owner refused /private/user/path');
  const diagnostics = [];
  t.mock.method(console, 'error', (...args) => diagnostics.push(args));
  const reads = createMainTranscriptReads({ getSession: () => session, getDbPath: () => '/db', getResolveTimeoutMs: () => 1,
    runReadPoolOp: async () => ({ status: 'found', known: true, thread: { id: 'agent' },
      resolved: { agentSessionId: 'agent', rolloutPath: '' } }),
    applyCodexLink: () => { session._agentMappingPromise = Promise.reject(durability); return true; },
    reportError: () => { throw new Error('reporter failed /private/reporter/path'); } });
  await assert.rejects(reads.queueCodexLink('ctm', session, { kind: 'resume', threadId: 'agent' }), (error) => error === durability);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics.flat().join(' '), /CODEX_LINK_REPORTER_FAILED/);
  assert.doesNotMatch(diagnostics.flat().join(' '), /private|owner refused|reporter failed/);
});

test('main restore preparation uses required worker selection and copied startup task without constructor IO', async () => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const calls = [];
  const selection = { choice: { args: ['--resume', 'a'], source: 'agent_sessions', agentSessionId: 'a', row: {} }, cwdChoice: { changed: true, cwd: '/healed' } };
  const reads = createMainTranscriptReads({
    getDbPath: () => '/db', getTimeoutMs: () => 1, getResolveTimeoutMs: () => 3456,
    getHomeDir: () => '/home', getClaudeConfigDir: () => '/config',
    runReadPoolOp: async (op, payload, options) => { calls.push({ op, payload, options }); return { restoreSelection: selection }; },
  });
  assert.equal(calls.length, 0);
  const task = { session_id: 'ctm', args: ['old'], cwd: '/old' };
  assert.deepEqual(await reads.prepareRestoreSelection(task, 'claude'), selection);
  assert.equal(calls[0].op, 'resolveSessionFiles');
  assert.deepEqual(calls[0].payload.restoreTask, { ...task, ctm_session_id: 'ctm' });
  assert.notEqual(calls[0].payload.restoreTask, task);
  assert.equal(calls[0].payload.homeDir, '/home');
  assert.equal(calls[0].payload.claudeConfigDir, '/config');
  assert.equal(calls[0].payload.restoreAgentType, 'claude');
  assert.equal(calls[0].options.timeoutMs, 3456);
  for (const result of [null, {}, { restoreSelection: { choice: null, cwdChoice: {} } },
    { restoreSelection: { choice: { args: [], invalidAgentSessionIds: 'not authoritative rows' }, cwdChoice: { changed: false } } }]) {
    const unavailable = createMainTranscriptReads({ getDbPath: () => '/db', getResolveTimeoutMs: () => 1, getHomeDir: () => '/home', getClaudeConfigDir: () => '', runReadPoolOp: async () => result });
    await assert.rejects(unavailable.prepareRestoreSelection(task, 'claude'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  }
});

test('main restore backup preparation chunks64 and refuses unavailable/incomplete/reordered decisions without partial results', async () => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const candidates = Array.from({ length: 65 }, (_, i) => ({ livePath: `/live-${i}`, bakPath: `/bak-${i}` }));
  const calls = [];
  const make = (runReadPoolOp) => createMainTranscriptReads({ getDbPath: () => '/db', getResolveTimeoutMs: () => 1234, getHomeDir: () => '/home', getClaudeConfigDir: () => '', runReadPoolOp });
  const reads = make(async (op, payload, options) => {
    calls.push({ op, payload, options });
    return { restoreBakDecisions: payload.restoreBakCandidates.map((c) => ({ ...c, eligible: false, reason: 'live_conversation' })) };
  });
  assert.deepEqual(await reads.prepareRestoreBackups([]), []);
  assert.equal(calls.length, 0);
  assert.equal((await reads.prepareRestoreBackups(candidates)).length, 65);
  assert.deepEqual(calls.map((call) => call.payload.restoreBakCandidates.length), [64, 1]);
  assert.ok(calls.every((call) => call.op === 'resolveSessionFiles' && call.options.timeoutMs === 1234));
  for (const response of [null, {}, { restoreBakDecisions: [] }, { restoreBakDecisions: [{ ...candidates[1], eligible: false }] }]) {
    const failed = make(async () => response);
    assert.equal(await failed.prepareRestoreBackups([candidates[0]]), null);
    await assert.rejects(failed.prepareRestoreBackups([candidates[0]], { requireAvailable: true }), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  }
  let batch = 0;
  const partial = make(async (op, payload) => {
    if (++batch === 2) throw new Error('second batch unavailable');
    return { restoreBakDecisions: payload.restoreBakCandidates.map((c) => ({ ...c, eligible: false })) };
  });
  assert.equal(await partial.prepareRestoreBackups(candidates), null);
});

const root = path.join(__dirname, '..');
const indexPath = path.join(root, 'public', 'index.html');
const html = readDashboardClientSource(root);


const RESTORE_FNS = [
  '_terminalRestoreHash',
  '_terminalRestoreDataSignature',
  '_terminalRestorePlainSignature',
  '_terminalRestoreForceRequested',
  '_terminalRestoreFidelity',
  '_restorePayloadIdentity',
  '_restorePayloadIdentityMatches',
  '_restoreIdentityFastpathEnabled',
  '_maybeSkipDuplicateTerminalRestore',
  '_recordTerminalRestoreApplied',
  '_terminalBufferRestoreSignature',
  '_terminalBufferPlainSignature',
  '_terminalBufferHasMeaningfulContent',
  '_beginDestructiveSnapshotReplay',
  '_restoreSnapshotDataImpl',
];

function restoreSource() {
  return RESTORE_FNS.map((name) => extractFunctionSource(html, name, { kind: 'function' , sourcePath: indexPath }).text).join('\n');
}

function fakeLine(text) {
  return { translateToString: () => text };
}

function fakeSession(overrides = {}) {
  const bufLen = overrides.bufLen != null ? overrides.bufLen : 5;
  const term = {
    cols: overrides.cols || 80,
    rows: overrides.rows || 24,
    buffer: {
      active: {
        type: 'normal',
        baseY: overrides.baseY != null ? overrides.baseY : 50,
        viewportY: 0,
        length: bufLen,
        getLine: () => fakeLine(overrides.visibleText || 'agent output line'),
      },
    },
    clearTextureAtlas() {},
  };
  return {
    _id: 'session-1',
    term,
    _terminalMutationSeq: 0,
  };
}

function baseCtx({ spies }) {
  return {
    Object, Number, String, Date, Math, console, RegExp,
    window: { CTM_APPLY_SPAN: false, TerminalReconciler: undefined, StateSyncClient: undefined },
    localStorage: { getItem: () => null },
    // Everything below is a deliberate stub: this test is scoped to the identity
    // fast path's own decision logic (spy counts on the two expensive signature
    // functions + skip/apply outcome), not the write mechanics another suite already
    // covers. _restoreTransformChainCached is stubbed as an identity passthrough so the
    // constructed payloads reach the signature/identity code unchanged and predictably.
    _restoreTransformChainCached: (_s, text) => String(text || ''),
    _snapshotSourceIsFinalExit: () => false,
    _stripLeakedTerminalRestoreArtifacts: (text) => String(text || ''),
    _reconcileDampingEnabled: () => false,
    _ctmLocalEchoClear() {},
    _cacheL0SnapshotFrame() {},
    _resumeClientSessionId: (s) => s._id,
    _scheduleActivationPaintReport() {},
    _terminalRenderCheckFullyRendered() {},
    _markTerminalContentChanged() {},
    _restoreCapturedTerminalViewport() {},
    _forceTerminalPaint() {},
    _schedulePromptAnchorRebuild() {},
    _flowNoteReceived() {},
    _terminalChunkSizeForWrite: () => 1e9, // never chunk in this harness
    _beginPromptAnchorRestore: () => 'token',
    _settlePromptAnchorRestore() {},
    _runTerminalMutation: (_s, _kind, fn) => fn(),
    // The rows-only viewport fast path now adopts its grid
    // through the shared all-or-nothing primitive before replaying any grid-relative slice, so the vm
    // slice needs it. It is modelled honestly -- apply, then return the read-back verdict -- but this
    // file's `fakeSession()` terms carry no `resize()` (they model grid + buffer only, not the
    // chokepoint), so the stub falls back to assigning the grid directly. Every fixture here restores
    // at the grid it already holds (cols 80 / rows 24), where the real helper is an equal-grid no-op.
    _adoptTerminalGrid: (s, cols, rows) => {
      const c = Math.floor(Number(cols) || 0);
      const r = Math.floor(Number(rows) || 0);
      if (c < 1 || r < 1) return false;
      if (typeof s.term.resize === 'function') s.term.resize(c, r);
      else { s.term.cols = c; s.term.rows = r; }
      return Number(s.term.cols) === c && Number(s.term.rows) === r;
    },
    _restoreSigV2Enabled: () => false,
    // switch-local mutation accounting is covered by its own suite. These
    // fixtures never mutate between repeats, so the production helper's
    // exact-fresh branch is the relevant behavior here.
    _switchIdentityFastpathFreshnessOk: (s, prior) =>
      Number(prior?.mutationSeq || 0) === Number(s?._terminalMutationSeq || 0),
    TERMINAL_SYNC_FRAME_START: '\x1b[?2026h',
    TERMINAL_SYNC_FRAME_END: '\x1b[?2026l',
    TERMINAL_FULL_RESET_WITH_SCROLLBACK: '\x1bc\x1b[3J',
    chunkedWrite: (_s, _payload, done) => done(),
    _terminalWriteTracked: (_s, _payload, _source, done) => done(),
    spies,
  };
}

function buildCtx({ chunkedStatus } = {}) {
  const spies = { restoreSig: 0, plainSig: 0 };
  const ctx = baseCtx({ spies });
  if (chunkedStatus) {
    ctx.writeChunks = [];
    ctx.anchorSettlements = [];
    ctx.writeSettled = new Promise(resolve => {
      ctx._notifyTerminalWriterFlushCompletion = () => resolve();
    });
    Object.assign(ctx, {
      Promise, setTimeout, clearTimeout,
      TERMINAL_BULK_CHUNK_SIZE: 8192,
      TERMINAL_INTERACTIVE_CHUNK_SIZE: 4096,
      state: { activeTab: 'session-1' },
      _terminalChunkSizeForWrite: () => 8192,
      _terminalCoalesceInteractiveSynchronizedFrames: (_s, data) => data,
      _ctmCodexNativePendingCompletionActive: () => false,
      _codexNativeComposerStyleSemanticPromptBatch: (_s, data) => data,
      _isColdSeedSource: () => true,
      async _yield() {},
      async _terminalWriteTrackedAsync(s, data) {
        ctx.writeChunks.push(data);
        await ctx.beforeChunkWrite?.(s);
        return chunkedStatus;
      },
      _terminalRenderLedger: () => null,
      _terminalSynchronizedFrameBalanceDelta: () => 0,
      _terminalChunkEndPreservingSynchronizedFrameMarkers: (data, offset, size) => Math.min(data.length, offset + size),
      _requestTerminalPaintNudge() {},
      _terminalRenderMarkDirty() {},
      _beginTerminalFlushBatchLayout() {},
      _settleTerminalFlushBatchLayout() {},
      _scheduleTerminalWriterQueueFlush() {},
      _settlePromptAnchorRestore: (...args) => ctx.anchorSettlements.push(args),
    });
    ctx.window.CTM_WRITE_TIME_BUDGET = '0';
    ctx.window.TerminalWriteOutcome = require('../public/js/terminal-write-outcome');
  }
  vm.runInNewContext(
    `${restoreSource()}\n`
    + `${extractFunctionSource(html, '_seedPushOutSequence', { kind: 'function', sourcePath: indexPath }).text}\n`
    + (chunkedStatus ? `${extractFunctionSource(html, 'chunkedWrite', { kind: 'function', sourcePath: indexPath }).text}\n` : '')
    + 'const __realDataSig = _terminalRestoreDataSignature;\n'
    + 'const __realPlainSig = _terminalRestorePlainSignature;\n'
    + '_terminalRestoreDataSignature = function(...args) { spies.restoreSig += 1; return __realDataSig(...args); };\n'
    + '_terminalRestorePlainSignature = function(...args) { spies.plainSig += 1; return __realPlainSig(...args); };\n'
    + 'this._restoreSnapshotDataImpl = _restoreSnapshotDataImpl;\n'
    + 'this._recordTerminalRestoreApplied = _recordTerminalRestoreApplied;\n',
    ctx,
    { filename: indexPath },
  );
  return ctx;
}

function priorAppliedMetadata(s) {
  return {
    count: s._snapshotRestoreApplyCount,
    source: s._snapshotRestoreLastAppliedSource,
    at: s._snapshotRestoreLastAppliedAt,
    fp: s._snapshotScrollbackFp,
    cols: s._snapshotRestoreGridCols,
    appliedAt: s._snapshotRestoreAppliedAt,
    identity: s._lastRestoreIdentity,
  };
}

for (const writerChange of ['replace', 'remove']) {
  for (const status of ['complete', 'canceled']) {
    test(`a late restore returning ${status} after writer ${writerChange} cannot complete the replacement owner`, () => {
      const ctx = buildCtx();
      const s = fakeSession();
      Object.assign(s, {
        writer: { _snapshotGen: 7, queue: '' },
        _snapshotRestoreApplyCount: 7,
        _snapshotRestoreLastAppliedSource: 'prior',
        _snapshotRestoreLastAppliedAt: 11,
        _snapshotScrollbackFp: 'prior-fp',
        _snapshotRestoreGridCols: 80,
        _snapshotRestoreAppliedAt: 11,
      });
      const before = priorAppliedMetadata(s);
      let settleReplay;
      ctx._terminalWriteTracked = (_s, _data, _source, done) => { settleReplay = done; };
      const results = [];
      ctx._restoreSnapshotDataImpl(s, payload(500), result => {
        results.push(result);
        s._snapshotPending = false;
        s._snapshotRestoreInProgress = false;
      }, { source: 'snapshot', force: true });
      assert.equal(typeof settleReplay, 'function');
      s.writer = writerChange === 'replace' ? { ...s.writer } : undefined;
      s._snapshotPending = true;
      s._snapshotRestoreInProgress = true;
      settleReplay(status);
      assert.equal(results.length, 0, 'generation equality alone cannot establish writer ownership');
      assert.equal(s._snapshotPending, true);
      assert.equal(s._snapshotRestoreInProgress, true);
      assert.deepEqual(priorAppliedMetadata(s), before);
    });
  }
}

for (const rowsOnly of [false, true]) {
  for (const status of ['complete', 'canceled', 'content-v2-authority']) {
    test(`a superseded chunked ${rowsOnly ? 'viewport-only' : 'full'} restore returning ${status} cannot settle the newer restore`, async () => {
      const ctx = buildCtx({ chunkedStatus: status });
      const s = fakeSession();
      Object.assign(s, {
        writer: { _snapshotGen: 7, queue: '', scheduled: false, _syncFrameChunkingDepth: 0 },
        _snapshotRestoreApplyCount: 7,
        _snapshotRestoreLastAppliedSource: 'prior',
        _snapshotRestoreLastAppliedAt: 11,
        _snapshotScrollbackFp: 'prior-fp',
        _snapshotRestoreGridCols: 80,
        _snapshotRestoreAppliedAt: 11,
      });
      const before = priorAppliedMetadata(s);
      let releaseFirstWrite;
      const firstWrite = new Promise(resolve => { releaseFirstWrite = resolve; });
      let signalWriteStarted;
      const writeStarted = new Promise(resolve => { signalWriteStarted = resolve; });
      ctx.beforeChunkWrite = async () => { signalWriteStarted(); await firstWrite; };
      const results = [];
      ctx._restoreSnapshotDataImpl(s, payload(25000), result => {
        results.push(result);
        // The consumer's finishRestore releases these fields. An old completion
        // must never run after a newer snapshot has taken their ownership.
        s._snapshotPending = false;
        s._snapshotRestoreInProgress = false;
      }, {
        source: 'reflow', force: true, cols: 80, rows: 24,
        snapshotScrollbackFp: rowsOnly ? 'prior-fp' : 'next-fp',
        snapshotViewportOffset: rowsOnly ? 1 : 0,
      });
      await writeStarted;
      s.writer._snapshotGen += 1;
      s._snapshotPending = true;
      s._snapshotRestoreInProgress = true;
      releaseFirstWrite();
      await ctx.writeSettled;
      assert.equal(results.length, 0, 'old completion must not settle newer snapshot ownership');
      assert.equal(s._snapshotPending, true);
      assert.equal(s._snapshotRestoreInProgress, true);
      assert.deepEqual(priorAppliedMetadata(s), before);
      assert.equal(ctx.writeChunks.length, 1);
      if (!rowsOnly) assert.equal(ctx.anchorSettlements.length, 1, 'superseded full restore still releases its anchor token');
    });
  }
}

for (const rowsOnly of [false, true]) {
  for (const status of ['content-v2-authority', 'canceled', 'timeout', 'complete']) {
    test(`actual chunked ${rowsOnly ? 'viewport-only' : 'full'} restore settles ${status} once and records only success`, async () => {
      const ctx = buildCtx({ chunkedStatus: status });
      const s = fakeSession();
      Object.assign(s, {
        writer: { _snapshotGen: 0, queue: '', scheduled: false, _syncFrameChunkingDepth: 0 },
        _snapshotRestoreApplyCount: 7,
        _snapshotRestoreLastAppliedSource: 'prior',
        _snapshotRestoreLastAppliedAt: 11,
        _snapshotScrollbackFp: 'prior-fp',
        _snapshotRestoreGridCols: 80,
        _snapshotRestoreAppliedAt: 11,
      });
      const before = priorAppliedMetadata(s);
      const results = [];
      ctx._restoreSnapshotDataImpl(s, payload(25000), result => results.push(result), {
        source: 'reflow', force: true, cols: 80, rows: 24,
        snapshotScrollbackFp: rowsOnly ? 'prior-fp' : 'next-fp',
        snapshotViewportOffset: rowsOnly ? 1 : 0,
      });
      // This signal is the real writer's settlement, independent of whether the
      // restore caller correctly forwards refusal to its own completion callback.
      await ctx.writeSettled;
      assert.equal(results.length, 1, 'restore must settle once, including refusal');
      assert.equal(s.writer._chunking, false);
      if (!rowsOnly) assert.equal(ctx.anchorSettlements.length, 1, 'full restore releases its anchor token');
      if (status === 'complete') {
        assert.equal(results[0].skipped, false);
        assert.equal(s._snapshotRestoreApplyCount, 8);
        assert.equal(ctx.writeChunks.length, 4);
      } else {
        assert.equal(results[0].skipped, true);
        assert.equal(results[0].writeStatus, status === 'timeout' ? 'chunk-write-timeout' : status);
        assert.equal(ctx.writeChunks.length, 1);
        assert.deepEqual(priorAppliedMetadata(s), before);
      }
    });
  }
}

for (const status of ['content-v2-authority', 'canceled', 'timeout', 'complete']) {
  test(`a superseded durable seed push-out returning ${status} cannot record or settle the newer restore`, () => {
    const ctx = buildCtx({ chunkedStatus: 'complete' });
    const s = fakeSession();
    s.term.buffer.normal = { cursorY: 3 };
    Object.assign(s, {
      writer: { _snapshotGen: 7, queue: '' },
      _snapshotRestoreApplyCount: 7,
      _snapshotRestoreLastAppliedSource: 'prior',
      _snapshotRestoreLastAppliedAt: 11,
      _snapshotScrollbackFp: 'prior-fp',
      _snapshotRestoreGridCols: 80,
      _snapshotRestoreAppliedAt: 11,
    });
    const before = priorAppliedMetadata(s);
    let settlePushOut;
    ctx._terminalWriteTracked = (_s, _data, source, done) => {
      if (source === 'restore-seed-push-out') settlePushOut = done;
      else done('complete');
    };
    const results = [];
    ctx._restoreSnapshotDataImpl(s, payload(500), result => results.push(result), {
      source: 'snapshot', force: true, durableSeed: true,
    });
    assert.equal(typeof settlePushOut, 'function', 'the real restore must reach its push-out write');
    s.writer._snapshotGen += 1;
    s._snapshotPending = true;
    s._snapshotRestoreInProgress = true;
    settlePushOut(status);
    assert.equal(results.length, 0, 'the old push-out must not complete a newer restore');
    assert.equal(s._snapshotPending, true);
    assert.equal(s._snapshotRestoreInProgress, true);
    assert.deepEqual(priorAppliedMetadata(s), before);
  });

  test(`durable seed push-out settles ${status} once and preserves applied metadata on refusal`, async () => {
    const ctx = buildCtx({ chunkedStatus: 'complete' });
    const s = fakeSession();
    s.term.buffer.normal = { cursorY: 3 };
    Object.assign(s, {
      _snapshotRestoreApplyCount: 7,
      _snapshotRestoreLastAppliedSource: 'prior',
      _snapshotRestoreLastAppliedAt: 11,
      _snapshotScrollbackFp: 'prior-fp',
      _snapshotRestoreGridCols: 80,
      _snapshotRestoreAppliedAt: 11,
    });
    const before = priorAppliedMetadata(s);
    const sources = [];
    ctx._terminalWriteTracked = (_s, _data, source, done) => {
      sources.push(source);
      done(source === 'restore-seed-push-out' ? status : 'complete');
    };
    const results = [];
    ctx._restoreSnapshotDataImpl(s, payload(500), result => results.push(result), {
      source: 'snapshot', force: true, durableSeed: true,
    });
    assert.deepEqual(sources, ['snapshot', 'restore-seed-push-out']);
    assert.equal(results.length, 1, 'push-out must neither hang nor recursively restart itself');
    if (status === 'complete') {
      assert.equal(results[0].skipped, false);
      assert.equal(s._snapshotRestoreApplyCount, 8);
    } else {
      assert.equal(results[0].skipped, true);
      assert.equal(results[0].writeStatus, status);
      assert.deepEqual(priorAppliedMetadata(s), before);
    }
  });
}

function runRestore(ctx, s, data, opts) {
  return new Promise((resolve) => {
    ctx._restoreSnapshotDataImpl(s, data, resolve, opts);
  });
}

function payload(len, opts = {}) {
  const filler = opts.filler || 'x';
  let text = filler.repeat(len);
  if (opts.middleMarker) {
    const mid = Math.floor(len / 2);
    text = text.slice(0, mid) + opts.middleMarker + text.slice(mid + opts.middleMarker.length);
  }
  return text;
}

for (const rowsOnly of [false, true]) {
  for (const status of ['content-v2-authority', 'canceled', 'timeout']) {
    test(`a ${rowsOnly ? 'viewport-only' : 'full'} restore rejected as ${status} retains prior applied metadata`, async () => {
      const ctx = buildCtx();
      const s = fakeSession();
      Object.assign(s, {
        _snapshotRestoreApplyCount: 7,
        _snapshotRestoreLastAppliedSource: 'prior',
        _snapshotRestoreLastAppliedAt: 11,
        _snapshotScrollbackFp: 'prior-fp',
        _snapshotRestoreGridCols: 80,
        _snapshotRestoreAppliedAt: 11,
      });
      ctx._terminalWriteTracked = (_s, _data, _source, done) => done(status);
      const result = await runRestore(ctx, s, payload(500), {
        source: 'reflow', force: true, cols: 80, rows: 24,
        snapshotScrollbackFp: rowsOnly ? 'prior-fp' : 'next-fp',
        snapshotViewportOffset: rowsOnly ? 1 : 0,
      });
      assert.equal(result.skipped, true);
      assert.equal(result.writeStatus, status);
      assert.equal(s._snapshotRestoreApplyCount, 7);
      assert.equal(s._snapshotRestoreLastAppliedSource, 'prior');
      assert.equal(s._snapshotRestoreLastAppliedAt, 11);
      assert.equal(s._snapshotScrollbackFp, 'prior-fp');
      assert.equal(s._snapshotRestoreGridCols, 80);
      assert.equal(s._snapshotRestoreAppliedAt, 11);
      assert.equal(s._lastRestoreIdentity, undefined);
    });
  }
}

test('(a): identical repeat restore skips via identity fast path with zero full-signature calls', async () => {
  const ctx = buildCtx();
  const s = fakeSession();
  const data = payload(20000);
  const first = await runRestore(ctx, s, data, { seq: 101, source: 'snapshot' });
  assert.equal(first.skipped, false);
  assert.ok(ctx.spies.restoreSig >= 1 && ctx.spies.plainSig >= 1, 'first apply must compute full signatures');

  ctx.spies.restoreSig = 0;
  ctx.spies.plainSig = 0;
  const second = await runRestore(ctx, s, data, { seq: 101, source: 'snapshot' });
  assert.equal(second.skipped, true);
  assert.equal(second.identityFastPath, true, 'second call must be the identity fast path, not the sig-based skip');
  assert.equal(ctx.spies.restoreSig, 0, 'identity fast path must not compute restoreSig');
  assert.equal(ctx.spies.plainSig, 0, 'identity fast path must not compute plainSig');
});

test('(b): a payload differing in byte length falls through to the full signature path', async () => {
  const ctx = buildCtx();
  const s = fakeSession();
  const first = await runRestore(ctx, s, payload(20000), { seq: 201, source: 'snapshot' });
  assert.equal(first.skipped, false);

  ctx.spies.restoreSig = 0;
  ctx.spies.plainSig = 0;
  const second = await runRestore(ctx, s, payload(20001), { seq: 202, source: 'snapshot' });
  assert.equal(second.skipped, false, 'a genuinely different payload must not be skipped');
  assert.ok(ctx.spies.restoreSig >= 1, 'byte-length mismatch must fall through to the full signature path');
});

test('(c): a byte/head/tail collision constructed with the SAME seq would wrongly match identity alone -- '
  + 'varying seq (what a real server does on any real content change) defeats it', async () => {
  const len = 20000;
  const base = payload(len);
  // Same length, same first 4096 bytes, same last 4096 bytes; middle differs. By
  // construction this collides bytes+headFnv+tailFnv -- the exact residual risk its
  // own cheap-identity definition ("byte length, seq/HWM match, first+last 4 KiB hash")
  // accepts for byte-sampling alone. Our implementation additionally requires an exact
  // seq match, which a real server never produces for two different payloads.
  const middleChanged = base.slice(0, 9000) + 'DIFFERENT-MIDDLE-CONTENT' + base.slice(9000 + 24);
  assert.equal(middleChanged.length, base.length, 'harness invariant: same length');
  assert.equal(middleChanged.slice(0, 4096), base.slice(0, 4096), 'harness invariant: same head 4KiB');
  assert.equal(middleChanged.slice(-4096), base.slice(-4096), 'harness invariant: same tail 4KiB');
  assert.notEqual(middleChanged, base, 'harness invariant: content genuinely differs');

  // Realistic case: server bumps seq on the real content change -- fast path must fall
  // through and the full signature path must correctly NOT skip.
  const ctxReal = buildCtx();
  const sReal = fakeSession();
  await runRestore(ctxReal, sReal, base, { seq: 301, source: 'snapshot' });
  ctxReal.spies.restoreSig = 0; ctxReal.spies.plainSig = 0;
  const realResult = await runRestore(ctxReal, sReal, middleChanged, { seq: 302, source: 'snapshot' });
  assert.equal(realResult.skipped, false, 'different seq must defeat the byte/head/tail collision');
  assert.ok(ctxReal.spies.restoreSig >= 1, 'must fall through to the full signature path, which correctly applies the changed middle');

  // Documented worst case: an adversarial construction that ALSO forges a stale-but-
  // matching seq for genuinely different content. No cheap (sub-O(payload)) client
  // defense can fully rule this out -- it is the same class of accepted risk as an FNV
  // collision, and matches the literal identity definition. We assert the KNOWN
  // behavior here rather than silently accept a regression: if this ever starts
  // requiring a full-payload pass to distinguish (making this assertion start failing),
  // that's a signal the fast path's cost profile changed, not a correctness bug.
  const ctxAdversarial = buildCtx();
  const sAdversarial = fakeSession();
  await runRestore(ctxAdversarial, sAdversarial, base, { seq: 401, source: 'snapshot' });
  ctxAdversarial.spies.restoreSig = 0; ctxAdversarial.spies.plainSig = 0;
  const adversarialResult = await runRestore(ctxAdversarial, sAdversarial, middleChanged, { seq: 401, source: 'snapshot' });
  assert.equal(adversarialResult.skipped, true, 'documented: a stale-but-matching forged seq defeats the identity fast path (accepted residual risk, see comment above)');
  assert.equal(ctxAdversarial.spies.restoreSig, 0, 'documented: the adversarial case never reaches the full signature path either');
});

test('(d): CTM_RESTORE_IDENTITY_FASTPATH === false restores today\'s order (full signatures always computed)', async () => {
  const ctx = buildCtx();
  ctx.window.CTM_RESTORE_IDENTITY_FASTPATH = false;
  const s = fakeSession();
  const data = payload(20000);
  await runRestore(ctx, s, data, { seq: 501, source: 'snapshot' });
  ctx.spies.restoreSig = 0;
  ctx.spies.plainSig = 0;
  const second = await runRestore(ctx, s, data, { seq: 501, source: 'snapshot' });
  assert.equal(second.identityFastPath, undefined, 'fast path must never engage with the flag off');
  assert.ok(ctx.spies.restoreSig >= 1, 'flag off must compute restoreSig on every call, including an identical repeat');
  assert.ok(ctx.spies.plainSig >= 1, 'flag off must compute plainSig on every call, including an identical repeat');
});

test('GUARD: forcing the fast path off makes test (a)\'s own assertion fail, proving it is discriminating', async () => {
  const ctx = buildCtx();
  ctx.window.CTM_RESTORE_IDENTITY_FASTPATH = false; // same toggle as (d) -- reproduces the pre-fast-path order
  const s = fakeSession();
  const data = payload(20000);
  await runRestore(ctx, s, data, { seq: 601, source: 'snapshot' });
  ctx.spies.restoreSig = 0;
  ctx.spies.plainSig = 0;
  await runRestore(ctx, s, data, { seq: 601, source: 'snapshot' });
  assert.throws(
    () => assert.equal(ctx.spies.restoreSig, 0),
    /AssertionError/,
    'GUARD: without the reorder, the second identical restore recomputes restoreSig -- test (a) would fail here',
  );
});

// A claude alt-active restore seed cleans to the EMPTY STRING (44 of 44 snapshots measured under
// ~/.memda/data/scrollback), so "a seed was PREPARED" (restoreSeedPrepared !== null) must decide
// whether the restored-headless seed counts as applied -- never "the cleaned data is non-empty".
// These tests load the REAL server decision code: the provider gate text from 02-create-provider.js
// and the two decision functions from 45-restore-identity.js, each in a vm with stubbed deps. On
// base the gate reads `if (restoreSeedForHeadless)`, so this assertion is red there.
const CTM_LAYOUT_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
const RESTORE_IDENTITY_REL = `${CTM_LAYOUT_DIR}/server/parts/45-restore-identity.js`;
const PROVIDER_REL = `${CTM_LAYOUT_DIR}/lib/session-create/provider-process/parts/02-create-provider.js`;
const RESTORE_IDENTITY_FNS = [
  '_markRestoredHeadlessSeedApplied',
  '_restoreScrollbackFromSnapshotFile',
  '_readScrollbackSnapshotForRestore',
  '_enqueueRestoredScrollbackHydration',
  '_scheduleRestoreHydrationPump',
  '_pumpRestoredScrollbackHydration',
];

function restoreIdentitySeedVm(overrides = {}) {
  const session = overrides.session || { id: 's1', _ptyCols: 100, _ptyRows: 30 };
  const sessions = overrides.sessions || new Map([[session.id, session]]);
  const diagnostics = [];
  const cacheWrites = [];
  const cacheClears = [];
  const holds = [];
  const released = [];
  const hydrated = [];
  const snapshot = overrides.snapshot === undefined ? { data: 'RAW-STALE-PICTURE' } : overrides.snapshot;
  const sandbox = {
    setTimeout, clearTimeout, console, Number, String, Buffer, JSON, Date, Object, Array, Math,
    S: {
      sessions,
      _restoreHydrationQueue: [],
      _restoreHydrationSeq: 0,
      _restoreHydrationActive: false,
      _restoreHydrationTimer: null,
      RESTORE_SCROLLBACK_SESSION_GAP_MS: 1,
      resolveRestoreSeedEffectiveGrid,
      _serializedSnapshotHasStyleAttrs: () => false,
      _decideResumeReplaySkip: () => ({ skip: false, reason: 'test-fixture' }),
      detectAgentType: overrides.detectAgentType
        || ((cmd) => (String(cmd || '').includes('codex') ? 'codex' : (cmd ? 'claude' : null))),
      _hydrateRestoredScrollbackInBackground: (id, data, opts) => { hydrated.push({ id, data, opts }); },
      ...overrides.S,
    },
    wsOutbound: { recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }) },
    cachedSnapshot: {
      _cacheSerializedSnapshot: (s, resp, marker, opts) => {
        cacheWrites.push({ resp, marker, opts });
        return { stored: true, stale: false };
      },
      _snapshotOutputMarker: () => 'marker-1',
      _clearCachedSnapshot: (s, reason) => { cacheClears.push({ id: s && s.id, reason }); return true; },
    },
    stateSync: {
      _stateSyncHoldRestoreFrames: (id, reason) => holds.push({ id, reason }),
      _scheduleStateSyncRestoreHoldRelease: () => {},
      _stateSyncReleaseRestoreFrameHold: (id, reason) => released.push({ id, reason }),
    },
    getHeadless: { _getScrollbackStore: () => ({ read: () => snapshot, remove() {} }) },
  };
  const source = readLogicalSource(RESTORE_IDENTITY_REL);
  const extracted = RESTORE_IDENTITY_FNS
    .map((name) => extractFunctionSource(source, name, { kind: 'function', sourcePath: RESTORE_IDENTITY_REL }).text)
    .join('\n');
  vm.runInNewContext(
    `${extracted}\nthis.__restoreIdentity = { ${RESTORE_IDENTITY_FNS.join(', ')} };`,
    sandbox,
  );
  return { session, sandbox, fns: sandbox.__restoreIdentity, diagnostics, cacheWrites, cacheClears, holds, released, hydrated };
}

// The smallest faithful extraction of the 02-create-provider decision: the gate block that decides
// whether the prepared (possibly-cleaned-to-'') seed reached _markRestoredHeadlessSeedApplied.
function providerSeedAppliedGate() {
  const source = readLogicalSource(PROVIDER_REL);
  const call = source.indexOf('_markRestoredHeadlessSeedApplied(session, {');
  assert.ok(call > 0, 'the seed-applied call site must exist in 02-create-provider.js');
  const start = source.lastIndexOf('\n    if (', call);
  const end = source.indexOf('\n    }\n', call);
  assert.ok(start > 0 && end > start, 'the seed-applied gate must be a well-formed if-statement');
  return vm.runInNewContext(
    '(function (session, restoreSeedForHeadless, restoreSeedSnapshot, restoreSeedPrepared, '
    + `_markRestoredHeadlessSeedApplied) {\n${source.slice(start, end + '\n    }\n'.length)}\n})`,
    {},
  );
}

test('a prepared seed cleaned to "" still marks the restored-headless seed applied', () => {
  const ctx = restoreIdentitySeedVm();
  const gate = providerSeedAppliedGate();
  // A non-null restoreSeedPrepared whose cleaned data is the empty string (what an alt-active
  // claude snapshot produces) must still reach _markRestoredHeadlessSeedApplied.
  gate(ctx.session, '', { cols: 100, rows: 30 }, { data: '', seedAligned: false },
    ctx.fns._markRestoredHeadlessSeedApplied);
  assert.equal(ctx.session._restoredHeadlessFromSnapshotAtSpawn, true,
    'an EMPTY prepared seed must still set the spawn-seed flag (base left it unset)');
  assert.equal(ctx.session._restoredHeadlessSnapshotBytes, 0);
  assert.equal(ctx.session._restoreHydrationStatus, 'ready');
  assert.equal(ctx.cacheWrites.length, 0, 'an empty seed must never be cached');
  assert.deepEqual(ctx.cacheClears.map((c) => c.reason), ['restore-spawn-seed-empty-cache-cleared'],
    'an empty seed clears the dead process cached snapshot');
  const applied = ctx.diagnostics.find((row) => row.event === 'restore-spawn-seed-applied');
  assert.ok(applied, 'the applied diagnostic is still recorded for an empty seed');
  assert.equal(applied.details.bytes, 0);
});

test('guard: no prepared seed (null) leaves the spawn-seed flag unset', () => {
  const ctx = restoreIdentitySeedVm();
  const gate = providerSeedAppliedGate();
  gate(ctx.session, '', { cols: 100, rows: 30 }, null, ctx.fns._markRestoredHeadlessSeedApplied);
  assert.equal(ctx.session._restoredHeadlessFromSnapshotAtSpawn, undefined,
    'with no seed prepared there is nothing to mark');
  assert.equal(ctx.cacheWrites.length, 0);
});

test('_restoreScrollbackFromSnapshotFile returns early without enqueueing once the flag is set', () => {
  const session = { id: 's1', _restoredHeadlessFromSnapshotAtSpawn: true };
  const ctx = restoreIdentitySeedVm({ session, snapshot: { data: 'RAW-STALE-PICTURE' } });
  const bytes = ctx.fns._restoreScrollbackFromSnapshotFile('s1');
  assert.equal(bytes, 'RAW-STALE-PICTURE'.length, 'the early return still reports the snapshot length');
  assert.equal(ctx.sandbox.S._restoreHydrationQueue.length, 0, 'the raw stale snapshot must NOT be enqueued');
  assert.equal(ctx.holds.length, 0, 'no queue-path hold is armed for an already-applied seed');
  assert.deepEqual(ctx.released.at(-1), { id: 's1', reason: 'restore-spawn-seed-ready' });
});

test('guard: the same call DOES enqueue the raw snapshot when the flag is unset', () => {
  const session = { id: 's1' };
  const ctx = restoreIdentitySeedVm({ session, snapshot: { data: 'RAW-STALE-PICTURE' } });
  const bytes = ctx.fns._restoreScrollbackFromSnapshotFile('s1');
  assert.equal(bytes, 'RAW-STALE-PICTURE'.length);
  assert.equal(ctx.sandbox.S._restoreHydrationQueue.length, 1, 'without the flag the raw snapshot is enqueued as before');
  assert.equal(ctx.sandbox.S._restoreHydrationQueue[0].scrollData, 'RAW-STALE-PICTURE');
  // The queued pump must not fire after the test and call the stubbed hydrate.
  clearTimeout(ctx.sandbox.S._restoreHydrationTimer);
});
