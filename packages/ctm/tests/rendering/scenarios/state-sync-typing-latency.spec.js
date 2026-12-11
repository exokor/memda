// State-sync typing latency — a TYPING LATENCY measurement. With state-sync the client no longer echoes
// keystrokes locally; every char round-trips keystroke→WS→PTY→app-echo→worker mirror→frame→client.
// This measures the per-char keystroke→render latency so a regression in interactive feel is visible.
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const FAKE_TUI = path.join(__dirname, '..', 'fixtures', 'fake-tui-composer.js');

async function waitForTypingPipelineReady(page, sessionId) {
  await waitForTerminalActivationSettled(page, sessionId);
}

// Type `chars` into the active session one at a time at ~80ms cadence, measuring per-char
// keystroke→render latency (the typed prefix appearing in the client buffer).
async function measureTyping(page, sid) {
  return page.evaluate(async (id) => {
    const s = window._ctmState.sessions.get(id);
    const longFrames = [];
    let observer = null;
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longFrames.push({
            duration: Math.round(entry.duration),
            blockingDuration: Math.round(entry.blockingDuration || 0),
            pauseDuration: Math.round(entry.pauseDuration || 0),
            scripts: Array.from(entry.scripts || []).slice(0, 4).map(script => ({
              source: String(script.sourceURL || script.name || '').split('/').slice(-2).join('/'),
              fn: script.sourceFunctionName || '',
              duration: Math.round(script.duration || 0),
              forcedStyleAndLayoutDuration: Math.round(script.forcedStyleAndLayoutDuration || 0),
            })),
          });
        }
      });
      observer.observe({ type: 'long-animation-frame', buffered: false });
    } catch {}
    const bufText = () => {
      const b = s.term.buffer.active; let t = '';
      for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) t += l.translateToString(true) + '\n'; }
      return t;
    };
    const chars = 'the quick brown fox'.split('');
    const lat = []; const stageSnapshots = []; let predictionsSeen = 0;
    const rejectedDimReceipts = [];
    const originalReceipt = _sendStateSyncFrameReceipt;
    _sendStateSyncFrameReceipt = function(session, frame, disposition) {
      if (frame?.id === id && disposition === 'rejected-dims'
          && Array.isArray(frame.interactionIds) && frame.interactionIds.length > 0
          && rejectedDimReceipts.length < 10) {
        rejectedDimReceipts.push({
          seq: Number(frame.seq || 0),
          disposition: String(disposition || ''),
          interactions: frame.interactionIds.slice(),
          frameRows: Number(frame.rows || 0),
          frameCols: Number(frame.cols || 0),
          termRows: Number(session?.term?.rows || 0),
          termCols: Number(session?.term?.cols || 0),
        });
      }
      return originalReceipt(session, frame, disposition);
    };
    for (let i = 0; i < chars.length; i++) {
      const typed = chars.slice(0, i + 1).join('');
      window._ctmSendToTerminal(chars[i]);
      const sp = s._predict; if (sp && sp.count > 0) predictionsSeen++;
      const t0 = performance.now();
      const ms = await new Promise((res) => {
        const tick = () => {
          // the composer shows " > <typed>"; match the growing typed prefix inside it
          if (bufText().includes('> ' + typed)) return res(performance.now() - t0);
          if (performance.now() - t0 > 3000) return res(-1);
          requestAnimationFrame(tick);
        };
        tick();
      });
      lat.push(ms);
      if (ms >= 250 || ms < 0) {
        stageSnapshots.push({
          keyIndex: i,
          latencyMs: Math.round(ms),
          lastSeq: Number(s._stateSyncLastSeq || 0),
          lastRenderedSeq: Number(s._stateSyncLastRenderedSeq || 0),
          applyPending: !!s._stateSyncFrameApplyPending,
          applyPendingSeq: Number(s._stateSyncFrameApplyPendingSeq || 0),
          applyAgeMs: s._stateSyncFrameApplyStartedAt
            ? Math.round(Date.now() - Number(s._stateSyncFrameApplyStartedAt))
            : 0,
        });
      }
      // No fixed inter-keystroke cadence: the await above already ends on the state the next
      // keystroke needs -- the composer repainted with this char's echo (rAF-polled `> <typed>`), so
      // the loop runs one keystroke per painted frame. The latency samples collected here are
      // diagnostic only (the verdict below counts painted echoes, never a duration; "Latency
      // measurements are diagnostic only" in the perf case), so the spacing was irrelevant to it.
    }
    try { observer?.disconnect(); } catch {}
    _sendStateSyncFrameReceipt = originalReceipt;
    const ok = lat.filter(x => x >= 0).sort((a, b) => a - b);
    return {
      rttMs: s._predict ? s._predict.rttMs : null, predictionsSeen,
      typedOk: ok.length, total: chars.length,
      min: Math.round(ok[0]), median: Math.round(ok[Math.floor(ok.length / 2)]),
      max: Math.round(ok[ok.length - 1]), mean: Math.round(ok.reduce((a, b) => a + b, 0) / (ok.length || 1)),
      samples: lat.map(Math.round),
      stageSnapshots,
      rejectedDimReceipts,
      longFrames: longFrames.slice(-12),
    };
  }, sid);
}

// _isStateSyncTerminalDisposition (public/js/terminal/runtime-16.js) treats every disposition
// EXCEPT these four as terminal (exactly-once, deduped via _stateSyncTerminalSettlements). Kept
// as a literal list here (not re-derived from source) because it is the one contract this
// assertion verifies, not an implementation detail to stay slavishly in sync with.
const NON_TERMINAL_DISPOSITIONS = new Set(['received', 'apply-started', 'painted', 'apply-timeout']);

test.describe('state-sync typing latency', () => {
  test('trusted native typing reaches cat without duplicate terminal frame settlements (cat)', async ({ page }, testInfo) => {
    await openCTM(page);
    const flagOn = await page.evaluate(() => window.CTM_STATE_SYNC === true);
    expect(flagOn, 'state sync is a required runtime contract').toBe(true);

    const id = await createSession(page, 'sh', ['-c', 'cat']); // PTY echoes typed input
    await waitForTypingPipelineReady(page, id);
    await page.locator(`[id="term-${id}"] .xterm-helper-textarea`).focus();
    const chars = 'abcdefghijklmnopqrst';
    await page.evaluate((sid) => {
      const textarea = document.querySelector(`[id="term-${sid}"] .xterm-helper-textarea`);
      const events = [];
      const listener = (event) => {
        if (event.target === textarea && /^[a-t]$/.test(event.key)) events.push({ key: event.key, trusted: event.isTrusted });
      };
      window.__ctmFunctionalTyping = { events, cleanup: () => document.removeEventListener('keydown', listener, true) };
      window.__ctmStateSyncReceipts = [];
      document.addEventListener('keydown', listener, true);
    }, id);
    let events;
    let receiptState;
    try {
      await page.keyboard.type(chars);
      // One observable output condition, rather than twenty concurrent latency probes.
      await page.waitForFunction(({ sid, typed }) => {
        const buffer = window._ctmState.sessions.get(sid).term.buffer.active;
        let text = '';
        for (let row = 0; row < buffer.length; row += 1) text += buffer.getLine(row)?.translateToString(true) || '';
        return text.includes(typed);
      }, { sid: id, typed: chars }, { timeout: 0 });
      events = await page.evaluate(() => window.__ctmFunctionalTyping.events);
      await expect.poll(async () => {
        receiptState = await page.evaluate(({ sid, nonTerminal }) => {
          const terminalBySeq = new Map();
          const receipts = (window.__ctmStateSyncReceipts || []).filter(receipt => receipt.id === sid);
          const receivedSeqs = [...new Set(receipts
            .filter(receipt => receipt.disposition === 'received')
            .map(receipt => receipt.seq))];
          for (const receipt of receipts) {
            if (!nonTerminal.includes(receipt.disposition)) {
              terminalBySeq.set(receipt.seq, (terminalBySeq.get(receipt.seq) || 0) + 1);
            }
          }
          return { renderTest: window.__CTM_RENDER_TEST__, hook: !!window.CTMStateSyncReceiptTestHook,
            receivedSeqs, terminalBySeq: [...terminalBySeq], receipts: receipts.slice(-40),
            settled: receivedSeqs.length > 0 && receivedSeqs.every(seq => terminalBySeq.get(seq) === 1) };
        }, { sid: id, nonTerminal: [...NON_TERMINAL_DISPOSITIONS] });
        return receiptState.settled;
      }, { timeout: 0 }).toBe(true);
    } finally {
      await testInfo.attach('typing-receipts', { body: JSON.stringify(receiptState || {}), contentType: 'application/json' });
      if (!page.isClosed()) await page.evaluate(() => {
        window.__ctmFunctionalTyping?.cleanup(); delete window.__ctmFunctionalTyping;
      });
    }
    expect(events.map(row => row.key).join('')).toBe(chars);
    expect(events.every(row => row.trusted)).toBe(true);

    // Part 2 receipt hook: every frame this session received must have settled with exactly one
    // TERMINAL disposition (applied/superseded/rejected-*/reseed), never zero (dropped) or more
    // than one (duplicate settlement) — the exactly-once contract _stateSyncTerminalSettlements
    // exists to guarantee.
    // Use the same settled poll snapshot. Re-reading the live receipt array here can admit a
    // fresh received frame after the poll, manufacturing a false zero-terminal failure.
    const receivedSeqs = receiptState?.receivedSeqs || [];
    const terminalBySeq = new Map(receiptState?.terminalBySeq || []);
    expect(receivedSeqs.length).toBeGreaterThan(0);
    const unsettledOrOverCounted = receivedSeqs.filter(seq => terminalBySeq.get(seq) !== 1);
    expect(unsettledOrOverCounted).toEqual([]);
  });

  test('perf: measure keystroke→echo latency for a HEAVY per-keystroke redraw (Claude-like composer box)', async ({ page }) => {
    await openCTM(page);
    const flagOn = await page.evaluate(() => window.CTM_STATE_SYNC === true);
    test.skip(!flagOn, 'state-sync disabled — set CTM_STATE_SYNC=1');

    // Each keystroke triggers a full measured-viewport repaint the worker must re-extract. The fixture
    // follows SIGWINCH so activation resizes do not manufacture overflow/scroll work real TUIs avoid.
    const id = await createSession(page, 'node', [FAKE_TUI, '48'], { cols: 120, rows: 48 });
    await waitForTypingPipelineReady(page, id);
    const result = await measureTyping(page, id);
    result.interactionStages = await page.evaluate(async (sessionId) => {
      const response = await fetch('/api/diagnostics/perf-summary');
      const summary = await response.json();
      return (summary.typingInteractions?.interactions || [])
        .filter(row => row.sessionId === sessionId)
        .map(row => ({ inputSeq: row.inputSeq, complete: row.complete, stages: row.stages }));
    }, id);
    console.log('[typing-latency fake-tui]', JSON.stringify(result));
    expect(result.typedOk).toBeGreaterThan(15);
    expect(result.rejectedDimReceipts).toEqual([]);
    // Latency measurements are diagnostic only; delivery and receipts are the contract.
  });
});
