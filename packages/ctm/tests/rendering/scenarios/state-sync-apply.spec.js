// Option B state-sync — render-harness validation that a REAL browser xterm faithfully applies
// server-computed frames (keyframe + incremental diff) with correct content, styling, and ACKs.
// Patches are produced by the real server-side cell-diff, mirroring the production path.
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { Terminal: HeadlessTerminal } = require('@xterm/headless');
const { computeAnsiPatch } = require('../../../lib/state-sync/cell-diff');
const {
  serializeRowState,
  ROW_DIGEST_ALGORITHM,
} = require('../../../lib/state-sync/row-serializer');
installRenderIsolation(test);

const writeHeadless = (term, data) => new Promise((resolve) => term.write(data, resolve));

async function browserAuthorityFrames() {
  const cols = 24;
  const rows = 3;
  const g0 = { cols, rows, rowAnsi: ['line one', '\x1b[31mERR\x1b[0m two', 'three'] };
  const g1 = { cols, rows, rowAnsi: ['line one', '\x1b[31mERR\x1b[0m two', 'THREE-changed'] };
  const keyframePatch = computeAnsiPatch({ cols, rows: 0, rowAnsi: [] }, g0);
  const deltaPatch = computeAnsiPatch(g0, g1);
  const oracle = new HeadlessTerminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  const frame = (seq, baseSeq, gridRevision, baseGridRevision, kind, patch) => ({
    type: 'frame-v2',
    protocolVersion: 2,
    id: 'browser-v2',
    seq,
    baseSeq,
    gridRevision,
    baseGridRevision,
    kind,
    ansiPatch: patch.ansi,
    surface: { id: 'live', epoch: 1, top: 1, rows, cols },
    changedRows: patch.changedRows,
    rowDigests: {
      algorithm: ROW_DIGEST_ALGORITHM,
      values: patch.changedRows.map((row) => serializeRowState(
        oracle.buffer.active.getLine(oracle.buffer.active.baseY + row - 1),
        cols,
      ).digest),
    },
    cursor: {
      row: oracle.buffer.active.cursorY + 1,
      col: oracle.buffer.active.cursorX + 1,
      visible: true,
    },
  });
  await writeHeadless(oracle, keyframePatch.ansi);
  const keyframe = frame(1, 0, 1, 0, 'keyframe', keyframePatch);
  await writeHeadless(oracle, deltaPatch.ansi);
  const delta = frame(2, 1, 2, 1, 'delta', deltaPatch);
  oracle.dispose();
  return { keyframe, delta };
}

test.describe('state-sync client apply (real xterm)', () => {
  test('applies keyframe + incremental diff with correct content and ACKs', async ({ page }) => {
    await openCTM(page);

    // Server-side: two grids and the frames between them (keyframe then a one-row diff).
    const g0 = { cols: 24, rows: 3, rowAnsi: ['line one', '[31mERR[0m two', 'three'] };
    const g1 = { cols: 24, rows: 3, rowAnsi: ['line one', '[31mERR[0m two', 'THREE-changed'] };
    const keyframe = computeAnsiPatch({ cols: 24, rows: 0, rowAnsi: [] }, g0).ansi;
    const diff = computeAnsiPatch(g0, g1).ansi;
    expect(computeAnsiPatch(g0, g1).changedRowCount).toBe(1); // only row 3 changes

    const result = await page.evaluate(async ({ keyframe, diff }) => {
      const Term = window.Terminal;
      if (!Term) return { error: 'no window.Terminal' };
      const term = new Term({ cols: 24, rows: 3, scrollback: 50, allowProposedApi: true });
      const div = document.createElement('div');
      document.body.appendChild(div);
      term.open(div);
      try {
      const acks = [];
      const s = {};
      const deps = { sendAck: (n) => acks.push(n), requestKeyframe: () => {} };
      // A zero-byte write callback is xterm's exact queue-drain barrier; it proves the
      // preceding state-sync write has parsed without a wall-clock delay.
      const drain = () => new Promise((resolve) => term.write('', resolve));

      const a1 = window.StateSyncClient.applyFrame(s, term, {
        seq: 1, baseSeq: 0, gridRevision: 1, baseGridRevision: 0,
        surface: { epoch: 1 }, ansiPatch: keyframe,
      }, deps);
      await drain();
      const a2 = window.StateSyncClient.applyFrame(s, term, {
        seq: 2, baseSeq: 1, gridRevision: 2, baseGridRevision: 1,
        surface: { epoch: 1 }, ansiPatch: diff,
      }, deps);
      await drain();

      const buf = term.buffer.active;
      const rows = [0, 1, 2].map((i) => buf.getLine(buf.baseY + i).translateToString(true));
      return { rows, acks, baselineSeq: Number(s._stateSyncBaseline?.seq || 0), a1, a2 };
      } finally {
        term.dispose();
        div.remove();
      }
    }, { keyframe, diff });

    expect(result.error).toBeUndefined();
    expect(result.a1).toBe('apply');
    expect(result.a2).toBe('apply');
    expect(result.rows[0]).toBe('line one');
    expect(result.rows[1]).toBe('ERR two');
    expect(result.rows[2]).toBe('THREE-changed');
    expect(result.acks).toEqual([1, 2]);
    expect(result.baselineSeq).toBe(2);
  });

  // Re-expressed (delivery-path reset):
  // the old assertion was that content verification against real xterm cells GATED
  // the ACK ("before advancing revision ACKs") via sendNack/onContentSettled/frameContentState's
  // verifiedSeq ledger -- that gate is deleted. Content verification against real browser xterm
  // cells is a KEPT feature; only its role changed: it is REPORT-ONLY now, running from
  // _verifyContentReportOnly AFTER the ack already fired at write issue (state-sync-client.js
  // _writeAndComplete: sendAck at write issue -> onRendered/_verifyContentReportOnly from the
  // write's own callback), never gating and never NACKing. This re-expression drives the same
  // real frames through the same real xterm and
  // proves: (1) the ack for each frame fires immediately, without waiting on verification, (2)
  // verification still runs against the real rendered cells afterward and reports success via
  // onContentVerified, and (3) the rendered content is correct.
  test('content-v2 verifies real browser xterm cells as a report-only check that never gates the ACK', async ({ page }) => {
    await openCTM(page);
    const frames = await browserAuthorityFrames();
    const result = await page.evaluate(async ({ keyframe, delta }) => {
      const term = new window.Terminal({
        cols: keyframe.surface.cols,
        rows: keyframe.surface.rows,
        scrollback: 0,
        allowProposedApi: true,
      });
      const div = document.createElement('div');
      document.body.appendChild(div);
      term.open(div);
      const session = {};
      const acks = [];
      const verified = [];
      const diagnostics = [];
      const order = [];
      const verifiedWaiters = new Map();
      const deps = {
        cellCodec: window.StateSyncCellCodec,
        sendAck: (seq) => { acks.push(seq); order.push(`ack:${seq}`); },
        onContentVerified: (frame, res) => {
          verified.push({ seq: frame.seq, ok: res.ok });
          order.push(`verified:${frame.seq}`);
          verifiedWaiters.get(frame.seq)?.();
          verifiedWaiters.delete(frame.seq);
        },
        send: (message) => diagnostics.push(message),
      };
      const applyAndWaitVerified = async (frame) => {
        // The frame's own verification callback is the event this waits on: the client reports it
        // after the write, so the wait ends on the condition (the old loop polled for 3 s and then
        // returned anyway).
        const reported = new Promise((resolve) => { verifiedWaiters.set(frame.seq, resolve); });
        const action = window.StateSyncClient.applyFrame(session, term, frame, deps);
        await reported;
        return action;
      };
      const keyframeAction = await applyAndWaitVerified(keyframe);
      const deltaAction = await applyAndWaitVerified(delta);
      const rows = [0, 1, 2].map((index) => (
        term.buffer.active.getLine(term.buffer.active.baseY + index).translateToString(true)
      ));
      term.dispose();
      div.remove();
      return { keyframeAction, deltaAction, rows, acks, verified, diagnostics, order };
    }, frames);

    expect(result.keyframeAction).toBe('apply');
    expect(result.deltaAction).toBe('apply');
    expect(result.rows).toEqual(['line one', 'ERR two', 'THREE-changed']);
    expect(result.acks).toEqual([1, 2]);
    expect(result.verified).toEqual([{ seq: 1, ok: true }, { seq: 2, ok: true }]);
    expect(result.diagnostics).toEqual([]);
    // The ack for each frame is observed strictly before that frame's verification result --
    // proof that verification never gates the ack (report-only, after the write).
    expect(result.order.indexOf('ack:1')).toBeLessThan(result.order.indexOf('verified:1'));
    expect(result.order.indexOf('ack:2')).toBeLessThan(result.order.indexOf('verified:2'));
  });

  test('content-v2 sole-writer fence blocks browser-inferred Codex terminal mutations', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const term = new window.Terminal({ cols: 24, rows: 2, scrollback: 0, allowProposedApi: true });
      const container = document.createElement('div');
      document.body.appendChild(container);
      term.open(container);
      const session = {
        _id: 'sole-writer-fixture',
        term,
        meta: { agentType: 'codex', cmd: 'codex' },
        _stateSyncFrameContentV2: true,
      };
      const status = await new Promise((resolve) => {
        window._terminalWriteTracked(
          session,
          '\u001b[1;1HINFERRED',
          'codex-native-semantic-preview',
          resolve,
        );
      });
      const row = term.buffer.active.getLine(term.buffer.active.baseY).translateToString(true);
      const maintenanceHandled = window._scheduleCodexNativeComposerMaintenance(
        session,
        'sole-writer-fixture',
        0,
      );
      const blockedReason = session._stateSyncV2TerminalWriteBlockedReason;
      term.dispose();
      container.remove();
      return { status, row, maintenanceHandled, blockedReason };
    });

    expect(result).toEqual({
      status: 'content-v2-authority',
      row: '',
      maintenanceHandled: true,
      blockedReason: 'content-v2-authority',
    });
  });

  test('content-v2 geometry skew never mutates a delta and only a keyframe adopts the surface', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const makeSession = () => {
        const term = new window.Terminal({ cols: 20, rows: 4, scrollback: 0, allowProposedApi: true });
        const container = document.createElement('div');
        document.body.appendChild(container);
        term.open(container);
        const writes = [];
        const originalWrite = term.write.bind(term);
        term.write = (data, callback) => {
          writes.push(String(data || ''));
          return originalWrite(data, callback);
        };
        return {
          session: { term },
          term,
          writes,
          dispose() {
            term.dispose();
            container.remove();
          },
        };
      };
      const frame = (kind, baseSeq) => ({
        type: 'frame-v2',
        protocolVersion: 2,
        id: 'geometry-skew',
        seq: kind === 'keyframe' ? 3 : 2,
        baseSeq,
        gridRevision: kind === 'keyframe' ? 3 : 2,
        baseGridRevision: kind === 'keyframe' ? 0 : 1,
        kind,
        cols: 20,
        rows: 2,
        surface: { id: 'live', epoch: 2, top: 1, cols: 20, rows: 2 },
      });

      const delta = makeSession();
      const legacyGateResult = window._maybeReassertStateSyncDims(delta.session, frame('delta', 1));
      const deltaAdopted = window._adoptStateSyncContentSurfaceGrid(delta.session, frame('delta', 1));
      // Proving an ABSENCE (a skew delta never mutates the grid and never writes) needs a causal
      // barrier, not a delay: two animation frames run after every task and microtask those
      // two calls could have queued, so a deferred resize/write would have happened before the
      // assert below (the same barrier openCTM + terminal-helpers.js use).
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
      const deltaResult = {
        legacyGateResult,
        adopted: deltaAdopted,
        rows: delta.term.rows,
        writes: delta.writes,
      };
      delta.dispose();

      const keyframe = makeSession();
      const keyframeAdopted = window._adoptStateSyncContentSurfaceGrid(
        keyframe.session,
        frame('keyframe', 0),
      );
      const keyframeResult = {
        adopted: keyframeAdopted,
        rows: keyframe.term.rows,
        writes: keyframe.writes,
      };
      keyframe.dispose();
      return { deltaResult, keyframeResult };
    });

    expect(result.deltaResult).toEqual({
      legacyGateResult: false,
      adopted: false,
      rows: 4,
      writes: [],
    });
    expect(result.keyframeResult).toEqual({
      adopted: true,
      rows: 2,
      writes: [],
    });
  });

  test('queues a production-sized frame through real xterm without synchronous core parsing', async ({ page }) => {
    await openCTM(page);
    const cols = 218;
    const rows = 47;
    const grid = {
      cols,
      rows,
      rowAnsi: Array.from({ length: rows }, (_, row) =>
        `\x1b[3${row % 8}m${String(row + 1).padStart(2, '0')} ${'active codex output '.repeat(12)}\x1b[0m`.slice(0, cols)),
    };
    const keyframe = computeAnsiPatch({ cols, rows: 0, rowAnsi: [] }, grid).ansi;

    const result = await page.evaluate(async ({ cols, rows, keyframe }) => {
      const term = new window.Terminal({ cols, rows, scrollback: 50, allowProposedApi: true });
      const div = document.createElement('div');
      document.body.appendChild(div);
      term.open(div);

      let privateWriteCalls = 0;
      const originalWriteSync = term._core.writeSync.bind(term._core);
      term._core.writeSync = (...args) => {
        privateWriteCalls++;
        return originalWriteSync(...args);
      };
      const acks = [];
      const session = {};
      const rendered = [];
      const action = window.StateSyncClient.applyFrame(
        session,
        term,
        { seq: 1, baseSeq: 0, ansiPatch: keyframe, cursor: { row: rows, col: 1 } },
        { sendAck: seq => acks.push(seq), onRendered: frame => rendered.push(frame.seq) },
      );
      const immediate = { acks: [...acks], baselineSeq: session._stateSyncBaseline?.seq, rendered: [...rendered] };
      await new Promise(resolve => term.write('', resolve));
      const lastLine = term.buffer.active.getLine(rows - 1).translateToString(true);
      term.dispose();
      div.remove();
      return { action, immediate, acks, rendered, privateWriteCalls, lastLine };
    }, { cols, rows, keyframe });

    expect(result.action).toBe('apply');
    expect(result.privateWriteCalls).toBe(0);
    expect(result.immediate).toEqual({ acks: [1], baselineSeq: 1, rendered: [] });
    expect(result.rendered).toEqual([1]);
    expect(result.acks).toEqual([1]);
    expect(result.lastLine).toContain('47 active codex output');
  });

  test('a desync frame (missing base) requests a keyframe instead of applying a bad diff', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const Term = window.Terminal;
      const term = new Term({ cols: 10, rows: 2, allowProposedApi: true });
      const div = document.createElement('div'); document.body.appendChild(div); term.open(div);
      const s = { _stateSyncBaseline: { seq: 4, gridRevision: 4, surfaceEpoch: 1 } };
      let kfReason = null;
      const action = window.StateSyncClient.applyFrame(
        s, term, { seq: 9, baseSeq: 7, gridRevision: 9, baseGridRevision: 7, surface: { epoch: 1 }, ansiPatch: '[1;1HXX' },
        { sendAck: () => {}, requestKeyframe: (r) => { kfReason = r; } },
      );
      const text = term.buffer.active.getLine(0).translateToString(true);
      term.dispose();
      div.remove();
      return { action, kfReason, text, lastSeq: s._stateSyncBaseline.seq };
    });
    expect(result.action).toBe('request-keyframe');
    expect(result.kfReason).toMatch(/base=7/);
    expect(result.text).not.toContain('XX'); // must NOT have applied the diff onto the wrong base
    expect(result.lastSeq).toBe(4);
  });

  // The tolerated client-taller mismatch NEVER resizes the terminal down to the mirror
  // ('adopt-mirror-rows' was the reflow-storm trigger: term.resize → settle-fit re-proposed the
  // taller rows → full reflow serialize, looping for whole turns). The mirror is pinned to the
  // PTY grid (the server restores it after every foreign-dims serialize), so the provider never
  // paints below the mirror rows: the extra client rows are pure orphans and are CLEARED, even
  // while the provider owns the viewport. The frame still applies (returned false).
  test('active provider-owned prompt clears orphan rows without resizing the client terminal', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const Term = window.Terminal;
      const maybeReassert = window._maybeReassertStateSyncDims ||
        (typeof _maybeReassertStateSyncDims === 'function' ? _maybeReassertStateSyncDims : null);
      const providerBlocked = window._terminalProviderViewportMutationBlocked ||
        (typeof _terminalProviderViewportMutationBlocked === 'function' ? _terminalProviderViewportMutationBlocked : null);
      if (!Term) return { error: 'no window.Terminal' };
      if (!maybeReassert) return { error: 'no _maybeReassertStateSyncDims' };
      if (!providerBlocked) return { error: 'no _terminalProviderViewportMutationBlocked' };

      const term = new Term({ cols: 189, rows: 43, scrollback: 50, allowProposedApi: true });
      const div = document.createElement('div');
      document.body.appendChild(div);
      term.open(div);
      term.focus();
      const focusEl = div.querySelector('textarea');
      if (focusEl) focusEl.focus();

      const writes = [];
      const resizes = [];
      const rawWrite = term.write.bind(term);
      const rawResize = term.resize.bind(term);
      term.write = (data, cb) => {
        writes.push(String(data || ''));
        return rawWrite(data, cb);
      };
      term.resize = (cols, rows) => {
        resizes.push({ cols, rows });
        return rawResize(cols, rows);
      };

      const s = {
        _id: 'state-sync-row-mismatch-test',
        agentType: 'codex',
        meta: { agentType: 'codex' },
        term,
        container: div,
        _terminalInputDraft: { text: 'pending approval response' },
      };

      const before = {
        cols: term.cols,
        rows: term.rows,
        providerOwnsViewport: providerBlocked(s),
        focused: document.activeElement ? div.contains(document.activeElement) : false,
      };
      const returned = maybeReassert(s, { id: s._id, cols: 189, rows: 41 });
      const orphanClearWrites = writes.filter((w) => w.includes('\x1b[42;1H') || w.includes('\x1b[43;1H'));
      return {
        returned,
        before,
        after: { cols: term.cols, rows: term.rows },
        resizes,
        orphanClearWrites,
      };
    });

    expect(result.error).toBeUndefined();
    expect(result.before.providerOwnsViewport).toBe(true);
    expect(result.before.focused).toBe(true);
    expect(result.returned).toBe(false);
    expect(result.after).toEqual({ cols: 189, rows: 43 }); // terminal keeps ITS dims — never resized to the mirror
    expect(result.resizes).toEqual([]);
    expect(result.orphanClearWrites.length).toBeGreaterThan(0); // rows 42-43 cleared as orphans
  });

  test('initial state-sync content consumes the restore placeholder before later raw output', async ({ page }) => {
    await openCTM(page);
    const keyframe = computeAnsiPatch(
      { cols: 32, rows: 0, rowAnsi: [] },
      { cols: 32, rows: 3, rowAnsi: ['READY', '', ''] },
    ).ansi;

    const result = await page.evaluate(async ({ keyframe }) => {
      const id = 'state-sync-placeholder-consume';
      const term = new window.Terminal({ cols: 32, rows: 3, scrollback: 20, allowProposedApi: true });
      const div = document.createElement('div');
      div.id = 'term-' + id;
      document.body.appendChild(div);
      term.open(div);
      const originalSend = window.send;
      window.send = () => {};
      const s = {
        _id: id,
        agentType: 'codex',
        meta: { agentType: 'codex', cmd: 'codex' },
        term,
        container: div,
        writer: { queue: '', scheduled: false, _chunking: false, followMode: true, _userScrollLocked: false },
        _restorePlaceholderActive: true,
        _restoreStartupNoticeActive: true,
      };
      window._ctmState.sessions.set(id, s);
      window._ctmState.activeTab = id;

      onStateSyncFrame({
        type: 'frame', id, seq: 1, baseSeq: 0, cols: 32, rows: 3,
        ansiPatch: keyframe, cursor: { row: 1, col: 6 },
      });
      // The applied frame is the state this waits on: the handler builds and dispatches the
      // frame synchronously, and two animation frames run after every task and microtask it
      // queued, so the placeholder flags it clears are settled before they are read (the old
      // 50 ms delay was a guess at that).
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
      const nextRawOutput = _consumeRestorePlaceholderForLiveOutput(s, 'NEXT');

      window.send = originalSend;
      window._ctmState.sessions.delete(id);
      term.dispose();
      div.remove();
      return {
        placeholder: !!s._restorePlaceholderActive,
        startupNotice: !!s._restoreStartupNoticeActive,
        nextRawOutput,
      };
    }, { keyframe });

    expect(result.placeholder).toBe(false);
    expect(result.startupNotice).toBe(false);
    expect(result.nextRawOutput).toBe('NEXT');
  });

});
