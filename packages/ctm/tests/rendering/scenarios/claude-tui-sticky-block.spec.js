// @ts-check
// Reproduces the Claude Code "running session" rendering bug from user
// screenshot: a long-running Claude Code turn emits a sticky TUI block
// (spinner + task list with strike-through completed + in-progress + pending)
// that re-renders many times via cursor-up + clear + redraw. Interleaved
// tool-output bursts push the block down.
//
// The observed visual symptoms (in user's CTM tab running Claude Code):
//   - Occasional duplicate spinner lines leaking into scrollback.
//   - Task list items appearing twice or the wrong item marked in-progress.
//   - `⎿` fold indicators drifting to inconsistent columns.
//
// Root cause (hypothesis, this test validates): CTM's output-budget
// throttler (64KB / 32ms) can split a cursor-up + clear + redraw into
// separate WS batches. If the cursor-up arrives but the subsequent clear
// is dropped or reordered, the new frame lands on a stale row, leaving
// artifacts.
//
// Assertion strategy: after N redraw cycles + interleaved bursts, the
// terminal buffer must contain EXACTLY ONE sticky block matching the
// final state. Anything more = rendering corruption.

'use strict';
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  getTerminalText, getTerminalDimensions,
  collectConsoleErrors, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

function fakeClaudeNodePath() {
  const target = path.join(os.tmpdir(), 'ctm-fake-claude-composer-node');
  try { fs.unlinkSync(target); } catch {}
  fs.symlinkSync(process.execPath, target);
  return target;
}

/** Filter noisy GPU / network errors so we only see real client bugs. */
function realErrors(errors) {
  return (errors || []).filter(e =>
    e.type === 'error' &&
    !/GL_|WebGL|SwiftShader|ANGLE|net::ERR_|Failed to load resource|404/.test(e.text)
  );
}

installRenderIsolation(test);

// Event-bound barrier for "this session's output has been applied and the client is caught up".
// Waits for the rAF write batcher and flush path to drain -- `writer.scheduled` / `_chunking` /
// `queue` in public/js/terminal/runtime-15.js:1290-1320 and public/js/terminal/runtime-10.js:811-844,
// the same triple the client itself reads as "pending writes" (runtime-10.js:1210-1211) -- and for
// the snapshot-reconcile guard to lapse (`_reconcileInFlightUntil`, runtime-16.js:1174-1185), then
// for two frames to paint. That pipeline going quiescent is the ordered event the fixed
// post-render margins stood in for, and it is the causal barrier the negative assertions below
// need; the double-rAF paint barrier is tests/rendering/helpers/terminal-helpers.js:71.
async function waitForTransportQuiescent(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s?.term) return false;
    const writer = s.writer;
    if (writer && (writer.scheduled || writer._chunking || writer.queue)) return false;
    if (s._reconcileInFlightUntil && Date.now() < Number(s._reconcileInFlightUntil)) return false;
    return true;
  }, sessionId);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.describe('Claude Code sticky-block TUI rendering', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('coalesces obsolete synchronized Claude composer frames before browser delivery', async ({ page }) => {
    test.setTimeout(120000);

    await page.evaluate(() => {
      window.__ctmClaudeComposerOutputs = [];
      const ws = window._ctmState && window._ctmState.ws;
      window.__ctmClaudeComposerProbe = {
        socket: ws,
        socketGeneration: Number(window._ctmState?._socketGeneration || 0),
        messages: [],
        droppedMessages: 0,
      };
      if (!ws || ws.__ctmClaudeComposerCaptureInstalled) return;
      ws.__ctmClaudeComposerCaptureInstalled = true;
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          const probe = window.__ctmClaudeComposerProbe;
          if (probe) {
            if (probe.messages.length < 160) {
              const raw = typeof ev.data === 'string' ? ev.data : '';
              probe.messages.push({
                type: String(msg?.type || ''),
                id: String(msg?.id || msg?.sessionId || ''),
                seq: Number.isSafeInteger(msg?.seq) ? msg.seq : null,
                boot: raw.includes('===CLAUDE_COMPOSER_BOOT==='),
                latest: raw.includes('CLAUDE_LATEST_PROMPT_READY'),
                stale: raw.includes('CLAUDE_STALE_FRAME_'),
              });
            } else {
              probe.droppedMessages += 1;
            }
          }
          // Terminal bytes reach the client over more than one route. `terminal-bootstrap-result`
          // (lib/terminal-bootstrap.js composeTerminalBootstrapResult) is the attach/seed route and
          // carries its ANSI in `ansi` (mode 'base' | 'keyframe'); ignoring it made this capture read
          // an empty clear frame while `waitForTerminalOutput` had already seen the text.
          if (msg && (msg.type === 'output' || msg.type === 'frame' || msg.type === 'frame-v2' || msg.type === 'snapshot' || msg.type === 'terminal-dirty' || msg.type === 'terminal-bootstrap-result')) {
            window.__ctmClaudeComposerOutputs.push({
              type: msg.type,
              id: msg.id,
              data: msg.data || msg.ansiPatch || msg.ansi || '',
            });
          }
        } catch {}
      });
    });

    const sid = await createSession(page, fakeClaudeNodePath(), [
      path.join(MOCK_DIR, 'claude-composer-sync-redraw.js'),
    ], { rows: 42, cols: 140 });

    await waitForTerminalOutput(page, 'CLAUDE_LATEST_PROMPT_READY', { sessionId: sid });
    // The mock writes its boot banner + 16 stale frames + the final full-clear frame in ONE batch
    // (mock-programs/claude-composer-sync-redraw.js:29-39), so the wait above already proves the
    // final frame was parsed. Drain the client's own write path before reading the transport
    // capture: that drain -- not an 800 ms margin -- is the ordered event this waited for, and it
    // is the barrier the `terminalDirtyCount === 0` / no-stale-text negatives below need.
    await waitForTransportQuiescent(page, sid);

    const text = await getTerminalText(page, sid);
    const capture = await page.evaluate((sessionId) => {
      const events = (window.__ctmClaudeComposerOutputs || []).filter((event) => event.id === sessionId);
      const probe = window.__ctmClaudeComposerProbe;
      return {
        terminalDirtyCount: events.filter((event) => event.type === 'terminal-dirty').length,
        frameV2Count: events.filter((event) => event.type === 'frame-v2').length,
        output: events.map((event) => event.data || '').join('\n'),
        diagnostic: {
          sameSocket: probe?.socket === window._ctmState?.ws,
          installedGeneration: probe?.socketGeneration ?? null,
          currentGeneration: Number(window._ctmState?._socketGeneration || 0),
          droppedMessages: Number(probe?.droppedMessages || 0),
          messages: (probe?.messages || []).filter((event) => !event.id || event.id === sessionId)
            .map(({ id, ...summary }) => summary),
        },
      };
    }, sid);

    console.log(`Composer frame-v2 messages for session: ${capture.frameV2Count}`);
    if (!capture.output.includes('CLAUDE_LATEST_PROMPT_READY')) {
      await test.info().attach('composer-transport-boundary', {
        body: Buffer.from(JSON.stringify(capture.diagnostic, null, 2)),
        contentType: 'application/json',
      });
    }
    expect(capture.terminalDirtyCount).toBe(0);
    expect(capture.frameV2Count).toBeGreaterThanOrEqual(1);
    expect(capture.output, JSON.stringify(capture.diagnostic)).toContain('CLAUDE_LATEST_PROMPT_READY');
    expect(capture.output).not.toContain('CLAUDE_STALE_FRAME_');
    expect(text).toContain('CLAUDE_LATEST_PROMPT_READY');
    expect(text).toContain('push it_take');
    expect(text).not.toContain('CLAUDE_STALE_FRAME_');
  });

  test('no duplicate sticky blocks after many redraw cycles', async ({ page }) => {
    test.setTimeout(180000);
    const errors = collectConsoleErrors(page);

    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'claude-tui-running-turn.js'),
    ]);

    // [DO-NOT-REVERT] Generous timeouts (40 s / 60 s) — this mock streams
    // 14 redraw cycles at 350 ms each (~5 s minimum wall clock) plus
    // post-render settle. Under headless Chromium + SwiftShader on a busy
    // host, the round-trip for the FIRST output ('===STICKY_INIT===') alone
    // can take 8-10 s through page.goto → ws open → handleCreate → PTY
    // spawn → first onData → flushOutput → ws.send → onOutput → RAF flush
    // → buffer. Tighter timeouts produce flake without testing anything
    // real about CTM's cursor-up frame handling.
    await waitForTerminalOutput(page, '===STICKY_INIT===', { sessionId: sid });
    // Wait for mock to complete its 14-tick cycle (~5 s wall clock + replay).
    await waitForTerminalOutput(page, '===STICKY_DONE===', { sessionId: sid });
    // Settle: the mock is done, so what was left was the client's own post-render work (write-path
    // drain + any in-flight snapshot reconcile). Wait for that pipeline to go quiescent instead of
    // a 1500 ms margin -- the pipeline state, not the clock, is what can still rewrite the buffer
    // the assertions below read.
    await waitForTransportQuiescent(page, sid);

    const text = await getTerminalText(page, sid);
    const lines = text.split('\n').map(l => l.trimEnd());

    // --- Assertion 1: exactly one "Running thorough rendering tests" spinner line ---
    // Claude Code re-renders this line in place. After the turn completes, it should
    // be REPLACED by the "All rendering tests passed" final line. If cursor-up frames
    // dropped, the stale spinner would remain visible alongside the final line.
    const spinnerLines = lines.filter(l => /Running thorough rendering tests\.\.\./.test(l));
    const finalLines = lines.filter(l => /All rendering tests passed/.test(l));

    console.log(`Spinner lines in final buffer: ${spinnerLines.length}`);
    console.log(`Final-result lines: ${finalLines.length}`);
    if (spinnerLines.length > 0) {
      console.log('Residual spinner lines:', spinnerLines.map(l => l.slice(0, 100)));
    }

    expect(finalLines.length).toBeGreaterThanOrEqual(1);
    // Allow up to 1 residual spinner (can happen on the exact final-frame race).
    // More than 1 means cursor-up frames were dropped during re-render.
    expect(spinnerLines.length).toBeLessThanOrEqual(1);

    // --- Assertion 2: "esc to interrupt" appears at most once ---
    // Same reasoning: sticky block is always overwritten in place.
    const escLines = lines.filter(l => l.includes('esc to interrupt'));
    console.log(`"esc to interrupt" lines: ${escLines.length}`);
    expect(escLines.length).toBeLessThanOrEqual(1);

    // --- Assertion 3: task list items appear in their FINAL done-with-strike form once ---
    // Each task label appears in the buffer whenever it's rendered. After all
    // sticky updates are collapsed into one, each label appears at most a few
    // times (scrollback of tool-output bursts may contain echoes). We tolerate
    // scrollback echo but cap at 3 — more = list duplication.
    for (const label of [
      'Design multi-tab stress test',
      'Run thorough rendering tests',
      'Report rendering misforms found',
    ]) {
      const count = lines.filter(l => l.includes(label)).length;
      console.log(`  "${label}" appears ${count} time(s)`);
      expect(count, `task label "${label}" over-duplicated`).toBeLessThanOrEqual(3);
    }

    // --- Assertion 4: ⎿ fold indicator alignment ---
    // Each ⎿ line should start with the same leading whitespace. If box chars
    // drifted columns, some lines would show ⎿ at col 0, others at col 2, etc.
    const foldLines = lines.filter(l => l.includes('⎿'));
    if (foldLines.length >= 2) {
      const indents = foldLines.map(l => l.match(/^(\s*)⎿/)?.[1]?.length ?? -1);
      const valid = indents.filter(i => i >= 0);
      const unique = new Set(valid);
      console.log(`⎿ fold lines: ${foldLines.length}, indent sizes: ${[...unique].sort((a,b)=>a-b).join(',')}`);
      // All ⎿ indents should be identical. More than one value = drift.
      expect(unique.size, '⎿ fold indicators drifted to different columns').toBeLessThanOrEqual(1);
    }

    // --- Assertion 5: no real console errors ---
    const bad = realErrors(errors);
    if (bad.length) console.log('Console errors:', bad.map(e => e.text.slice(0, 160)));
    expect(bad.length).toBe(0);

    // --- Assertion 6: terminal still responsive + dimensions sane ---
    const dims = await getTerminalDimensions(page, sid);
    expect(dims.cols).toBeGreaterThanOrEqual(40);
    expect(dims.rows).toBeGreaterThanOrEqual(10);
  });

  test('sticky block survives output-budget burst', async ({ page }) => {
    test.setTimeout(180000);

    // Use burst + sticky combo: spawn the sticky-TUI mock, let it run for a
    // bit, then fire a second session that emits a big burst (>64KB) to
    // trigger output-budget throttling. Switch back — the sticky block's
    // final state must still be coherent.
    const stickyId = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'claude-tui-running-turn.js'),
    ]);
    // [DO-NOT-REVERT] See comment in sibling test — timeout absorbs the
    // page.goto → handleCreate → PTY spawn → ws.send → onOutput chain
    // latency under headless Chromium load. 20 s was producing intermittent
    // flake while the first sticky-block frame was actually arriving.
    await waitForTerminalOutput(page, '===STICKY_INIT===', { sessionId: stickyId });
    // Let 5-6 redraw cycles happen: the mock's spinner line carries a deterministic per-render
    // elapsed stamp ("<floor(render/2)>m <(render*3)%60>s"), and '3m 18s' is render #6 — the 5th
    // 350 ms tick (mock-programs/claude-tui-running-turn.js:47,52,107-155). Waiting for that
    // parsed text is the same state the 2500 ms stood in for, without the clock.
    await waitForTerminalOutput(page, '3m 18s', { sessionId: stickyId });

    // Fire a burst session in a different tab.
    const burstId = await createSession(page, 'node', [
      '-e',
      // 120KB burst on stdout in tight loop — this exercises the output-budget
      // path. Keep alive after so the tab doesn't drop.
      "const line='x'.repeat(256)+'\\n'; for(let i=0;i<500;i++) process.stdout.write('B:'+i+' '+line); setInterval(()=>{},60000);",
    ]);
    // "Let the burst land" = the burst session's parsed buffer has actually filled up, which is the
    // event the 1500 ms stood in for (the burst session is created last, so it is the active tab
    // while we wait, i.e. it is not deferred by the hidden-tab rule below). The burst is 500 lines
    // of 262 chars (~130 KB); at the default 120 cols that is hundreds of buffer rows (capped only by
    // scrollback, default 1000), whether the client applies it incrementally or as a budget keyframe.
    // Measured on the client's applied buffer, not on the transport, so a coalesced/telescoped frame
    // still satisfies it.
    await page.waitForFunction((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      const buf = s?.term?.buffer?.active;
      return !!buf && buf.length >= 400;
    }, burstId);

    // Switch back to sticky and wait for completion.
    const { switchTab } = require('../helpers/terminal-helpers');
    await switchTab(page, stickyId);
    // The sibling sticky test documents first-frame latencies up to ~40s under
    // headless Chromium load. Here we intentionally add a 120KB competing burst,
    // so keep the completion wait in the same generous range.
    await waitForTerminalOutput(page, '===STICKY_DONE===', { sessionId: stickyId });
    // Same settle as the sibling test: the mock is done, so wait for the client's write path and
    // reconcile guard to quiesce rather than a 1500 ms margin.
    await waitForTransportQuiescent(page, stickyId);

    const text = await getTerminalText(page, stickyId);
    const lines = text.split('\n').map(l => l.trimEnd());

    const spinnerLines = lines.filter(l => /Running thorough rendering tests\.\.\./.test(l));
    const finalLines = lines.filter(l => /All rendering tests passed/.test(l));

    console.log(`After burst: spinner=${spinnerLines.length} final=${finalLines.length}`);
    expect(finalLines.length).toBeGreaterThanOrEqual(1);
    expect(spinnerLines.length).toBeLessThanOrEqual(1);
  });
});
