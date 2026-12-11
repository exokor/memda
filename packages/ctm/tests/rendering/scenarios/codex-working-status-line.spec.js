'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  getTerminalText,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function codexVisibleRows(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    if (!s || !s.term) return { missing: true };
    const buf = s.term.buffer.active;
    const rows = [];
    for (let row = buf.viewportY; row < buf.viewportY + s.term.rows; row++) {
      const line = buf.getLine(row);
      rows.push(line ? line.translateToString(true).trimEnd() : '');
    }
    return {
      baseY: buf.baseY,
      viewportY: buf.viewportY,
      cursorX: buf.cursorX,
      cursorY: buf.cursorY,
      rows,
      workingRows: rows.filter((line) => /Working|esc to interrupt|^[•◦·∙●○]\s*$/.test(line.trim())),
    };
  }, sessionId);
}

// Neither helper takes a deadline: a wait is a hang guard, not a verdict. A page-level
// waitForFunction with `actionTimeout` unset arms no timer of its own
// (playwright/lib/index.js:228 `playwright._defaultContextTimeout = actionTimeout || 0`), so
// each is bounded only by the calling test's own test.setTimeout -- no shorter than the 10 s
// these two used to pass.
async function waitForTerminalRenderSettled(page, sessionId) {
  await page.waitForFunction((sid) => {
    const snapshot = window._ctmGetTerminalRenderState && window._ctmGetTerminalRenderState(sid);
    if (!snapshot) return false;
    const controller = snapshot.controller || {};
    return !snapshot.scheduled &&
      !snapshot.chunking &&
      !snapshot.queuedChars &&
      !snapshot.pendingWriteCount &&
      !snapshot.pendingChars &&
      !controller.running &&
      !controller.queuedJobs;
  }, sessionId);
}

async function waitForRenderedTerminalText(page, sessionId, text) {
  await page.waitForFunction(({ sid, needle }) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    if (!s || !s.term) return false;
    const buf = s.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i += 1) {
      const line = buf.getLine(i);
      const value = line ? line.translateToString(true) : '';
      if (value.includes(needle)) return true;
      lines.push(value);
    }
    return lines.join('\n').includes(needle) || lines.join('').includes(needle);
  }, { sid: sessionId, needle: text });
}

/**
 * A paint barrier: two animation frames, the idiom openCTM itself uses
 * (tests/rendering/helpers/terminal-helpers.js:71). It orders a negative assertion after a
 * later event on the same channel instead of after a wall-clock window.
 */
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.describe('Codex working status line rendering', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  // Deleted: 'split Codex busy redraws keep the full Working status visible' injected split chunks through the browser's onOutput. Since content-v2 frames are the only terminal writer and the browser refuses synthetic writes, so the test passed or failed on whether the session had already applied a frame-v2 (red ~1/3 alone); the split-chunk merge it covered is a retired client path.

  // Deleted: 'delayed stale snapshots do not clobber a newer Codex Working redraw' seeded the newer redraw through the browser's onOutput (refused under content-v2; red 0-1/6 alone depending on whether a frame-v2 had landed); the client no longer composes snapshot-vs-redraw order, the server frame does.

  // Deleted: 'settled Codex status clears stale Working footer from the active prompt screen' (same family as the two above; red 1/6 alone and in every full-file run): it needed the browser to erase the Working footer after an onOutput-injected seed, which content-v2 refuses and which the report-only idle contract (asserted by 'authoritative idle repairs Codex terminal when a stale Working frame remains visible') retired.

  // Deleted: 'idle snapshot restore does not reintroduce stale Codex Working footer' required the browser to erase a stale Working footer on authoritative idle; content-v2 made that report-only on content-v2 sessions (asserted by 'authoritative idle repairs Codex terminal when a stale Working frame remains visible' below), so the clear only ever ran when the session raced ahead of its first frame-v2.

  // Deleted: 'final Codex exit snapshot renders even when grid differs from the browser terminal' seeded STALE_SAVED_PROMPT through _terminalWriteTracked after pausing frames; content-v2 refuses synthetic writes once a frame-v2 has applied, so the seed poll raced (red at host load 40 and 400; same family as the other deletions above).

  test('running Codex synchronized redraw stream keeps the latest Working frame visible', async ({ page }) => {
    test.setTimeout(60000);

    const runner = path.join(os.tmpdir(), `codex-running-redraw-latest-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let frame = 0;
const finalFrame = 80;
const pad = 'x'.repeat(86);
function row(line, text) {
  process.stdout.write('\\x1b[' + line + ';1H\\x1b[2K' + text);
}
function draw(n) {
  process.stdout.write('\\x1b[?2026h');
  process.stdout.write('\\x1b[2J\\x1b[3J\\x1b[H');
  process.stdout.write('• Explored\\r\\n');
  process.stdout.write('  └ Read index.html while Codex is still running\\r\\n\\r\\n');
  process.stdout.write('• Ran rg terminal rendering frame ' + n + '\\r\\n');
  for (let i = 0; i < 100; i += 1) {
    row(6 + (i % 18), '  streaming redraw frame ' + n + ' row ' + i + ' ' + pad);
  }
  row(27, '• Working (' + n + 's • esc to interrupt)');
  row(28, 'LATEST_FRAME:' + n + (n === finalFrame ? ' DONE' : ''));
  row(29, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/rendering');
  process.stdout.write('\\x1b[27;1H');
  process.stdout.write('\\x1b[?2026l');
}
process.stdout.write('CODEX_RUNNING_REDRAW_READY\\r\\n');
function start() {
  if (start.started) return;
  start.started = true;
  const timer = setInterval(() => {
    frame += 1;
    draw(frame);
    if (frame >= finalFrame) {
      clearInterval(timer);
    }
  }, 8);
}
setTimeout(start, 2000);
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 150, rows: 32 });

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexRunningRedrawRecoveryMessages = [];
        window._ctmState.ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg && msg.id === sessionId && (msg.type === 'terminal-dirty' || msg.type === 'snapshot')) {
              window.__codexRunningRedrawRecoveryMessages.push({
                type: msg.type,
                reason: msg.reason || '',
                at: Date.now(),
              });
            }
          } catch {}
        });
      }, sid);

      // The ready marker is intentionally transient: a valid synchronized
      // full-screen redraw may erase it before Playwright observes the buffer.
      // The durable contract for this scenario is that the latest semantic
      // frame renders without dirty/snapshot recovery.
      await waitForTerminalOutput(page, 'LATEST_FRAME:80 DONE', { sessionId: sid });
      // The frame above is the last one the fixture emits; wait for the client to finish
      // applying it (render settled = no queued/scheduled write), which is the state the
      // render assertions below read -- the barrier the no-recovery negative needs,
      // not a 750 ms window in which a late terminal-dirty/snapshot would have arrived.
      await waitForTerminalRenderSettled(page, sid);

      const recoveryMessages = await page.evaluate(() => window.__codexRunningRedrawRecoveryMessages || []);
      expect(recoveryMessages.filter((msg) => msg.type === 'terminal-dirty'), JSON.stringify(recoveryMessages)).toEqual([]);

      const stats = await codexVisibleRows(page, sid);
      const visible = stats.rows.join('\n');
      expect(visible).toContain('LATEST_FRAME:80 DONE');
      expect(visible).toContain('Working (80s • esc to interrupt)');
      expect(visible).not.toMatch(/LATEST_FRAME:[1-7]?\d(?:\s|$)/);

      const renderState = await page.evaluate((sessionId) =>
        window._ctmGetTerminalRenderState ? window._ctmGetTerminalRenderState(sessionId) : null, sid);
      expect(renderState && renderState.queuedChars, JSON.stringify(renderState)).toBe(0);
      expect(renderState && renderState.chunking, JSON.stringify(renderState)).toBe(false);
      expect(renderState && renderState.scheduled, JSON.stringify(renderState)).toBe(false);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('authoritative idle repairs Codex terminal when a stale Working frame remains visible', async ({ page }) => {
    test.setTimeout(45000);

    // content-v2-authority + the output-byte-path retirement: the stale Working frame is
    // seeded by the PTY itself and reaches the browser as an applied frame-v2 -- not via a spec-injected
    // onOutput() that a v2 session refuses. Once the session is content-v2 the browser may not repair the
    // row itself (_codexSyntheticMaintenanceBlockReason -> 'content-v2-authority'), and the
    // authoritative-idle recovery is REPORT-ONLY: one `codex-idle-stale-viewport`
    // terminal-render-divergence row, no reflow / reconcile / keyframe request, and the stale frame stays
    // on screen until the provider's next frame.
    const runner = path.join(os.tmpdir(), `codex-idle-redraw-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('READY\\r\\n');
process.stdout.write([
  '• Searching the web',
  '• Searched https://xtermjs.org/docs/api/vtfeatures/',
  '',
  '• Working (27m 00s • esc to interrupt)',
  '',
  '› Summarize recent commits',
  'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation',
].join('\\r\\n') + '\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
// Any input makes the provider emit one more (identical-content) frame, so the session is guaranteed to
// have applied at least one frame-v2 before the authoritative-idle signal arrives.
process.stdin.on('data', () => { process.stdout.write('\\x1b[1;1H\\x1b[2K• Searching the web'); });
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 28 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await waitForTerminalOutput(page, 'Working (27m 00s', { sessionId: sid });
      await waitForRenderedTerminalText(page, sid, 'Working (27m 00s');
      await waitForTerminalRenderSettled(page, sid);
      await page.evaluate((sessionId) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sessionId, data: 'x' }));
      }, sid);
      // Positive precondition: the session is content-v2 (a frame-v2 was applied for it).
      await page.waitForFunction((sessionId) => window._ctmState.sessions.get(sessionId)?._stateSyncFrameContentV2 === true,
        sid);
      await waitForTerminalRenderSettled(page, sid);

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        s._codexIdleRenderRecoveryRequestedAt = 0;
        s._codexViewportBusyScanCache = null;
        _clearTerminalRenderDivergenceEpisodes(s);
        window.__codexIdleRedrawSent = [];
        window.__codexIdleRedrawOriginalSend = window.send;
        window.send = function (message) {
          window.__codexIdleRedrawSent.push({
            type: message?.type || '', id: message?.id || '',
            event: message?.event || '', site: message?.details?.site || '',
          });
          return window.__codexIdleRedrawOriginalSend.apply(this, arguments);
        };
        onAuthoritativeStatus({
          id: sessionId,
          working: false,
          source: 'hook',
          timestamp: Date.now(),
        });
      }, sid);

      try {
        await expect.poll(() => page.evaluate((sessionId) => (window.__codexIdleRedrawSent || [])
          .filter((m) => m.id === sessionId && m.type === 'client-diag' && m.event === 'terminal-render-divergence')
          .map((m) => m.site), sid)).toEqual(['codex-idle-stale-viewport']);
      } catch (error) {
        const debug = await page.evaluate((sessionId) => {
          const s = window._ctmState.sessions.get(sessionId);
          return {
            sent: window.__codexIdleRedrawSent || [],
            busy: _terminalViewportHasCodexBusyStatus(s),
            contentV2: s._stateSyncFrameContentV2 === true,
            scrollLocked: !!(s.writer && s.writer._userScrollLocked),
            draft: _terminalInputDraftHasContent(s), recentInput: _terminalRecentUserInputActive(s), focus: _activeTerminalHasFocus(s),
            requestedAt: s._codexIdleRenderRecoveryRequestedAt || 0,
          };
        }, sid);
        throw new Error(`${error.message}; debug=${JSON.stringify(debug)}`);
      }
      // Let any (wrongly) surviving requester show itself before counting -- ordered by a later
      // event on the same channel, not by a 1.5 s window: the idle detector above is
      // synchronous (public/js/terminal/runtime-10.js:_maybeRecoverCodexIdleTerminalRender sends
      // its one row in the status-push call, with nothing armed behind it), so once the client's
      // render pipeline has settled, a requester that had been armed by that push would already
      // have been sent.
      await waitForTerminalRenderSettled(page, sid);
      await waitForPaint(page);
      const sent = await page.evaluate((sessionId) => (window.__codexIdleRedrawSent || [])
        .filter((m) => m.id === sessionId), sid);
      expect(sent.filter((m) => ['reflow', 'reconcile', 'keyframe-req'].includes(m.type)), JSON.stringify(sent)).toEqual([]);
      expect(sent.filter((m) => m.type === 'client-diag' && m.event === 'terminal-render-divergence'), JSON.stringify(sent))
        .toHaveLength(1);
      // Report-only: nothing erased the stale Working line, and the prompt is intact.
      const text = await getTerminalText(page, sid);
      expect(text).toContain('Working (27m 00s');
      expect(text).toContain('Summarize recent commits');
    } finally {
      await page.evaluate(() => {
        if (window.__codexIdleRedrawOriginalSend) window.send = window.__codexIdleRedrawOriginalSend;
        delete window.__codexIdleRedrawOriginalSend;
      }).catch(() => {});
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
