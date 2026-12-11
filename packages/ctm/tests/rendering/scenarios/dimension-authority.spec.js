// @ts-check
// Single dimension authority scenarios.
//
// Validates that the CLIENT owns the visible dims and the server ALWAYS
// serializes snapshots/fingerprints at the requesting client's dims:
//   - a snapshot restored after the viewport changed width is coherent
//     (no garbled/wrapped prompt) and the restored grid width matches the
//     server-reported snapshot dims (ptyCols) AND the client term width.
//   - rapid resize during live output heals without manual reflow.
//
// These are the regression guards for removing the old ±5-col tolerance +
// foreign-width replay band-aid in onSnapshot: with single dimension authority
// the server never serializes at a foreign width, so a coherent restore is
// guaranteed without the tolerance hack.
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput,
  getTerminalText, getTerminalDimensions, resizeViewport,
  screenshotTerminal, installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Install a spy that records the dims (ptyCols/ptyRows) of every snapshot frame
// the client APPLIES through onSnapshot, so we can assert the server serialized
// at the client's dims (no foreign-width frame ever lands).
async function installSnapshotDimSpy(page) {
  await page.evaluate(() => {
    window.__snapDims = [];
    if (window.__snapSpyInstalled) return;
    // onSnapshot is a top-level function declaration (global in the non-module
    // page script). Wrap the global binding so we observe every applied frame.
    const orig = (typeof onSnapshot === 'function') ? onSnapshot : null;
    if (!orig) return;
    window.__snapSpyInstalled = true;
    onSnapshot = function (msg) {
      try {
        if (msg && msg.data) {
          window.__snapDims.push({
            id: msg.id,
            ptyCols: Number(msg.ptyCols || msg.cols || 0),
            ptyRows: Number(msg.ptyRows || msg.rows || 0),
            interim: !!msg.interim,
            restoreSource: msg.restoreSource || '',
          });
        }
      } catch {}
      return orig.apply(this, arguments);
    };
  });
}

async function lastNonInterimSnapDims(page, sessionId) {
  return page.evaluate((sid) => {
    const list = (window.__snapDims || []).filter(d => d.id === sid && !d.interim && d.ptyCols > 0);
    return list.length ? list[list.length - 1] : null;
  }, sessionId);
}

// Highest `STREAM_LINE_<n>` whose FULL trailing dot run (12 dots) sits on one row. A token that
// was wrapped or that is still mid-write does not match, so a match proves the row was painted whole.
const STREAM_COMPLETE_RE = /STREAM_LINE_(\d+) \.{12}/g;
function newestCompleteStreamLine(text) {
  let newest = -1;
  for (const match of String(text).matchAll(STREAM_COMPLETE_RE)) {
    newest = Math.max(newest, Number(match[1]));
  }
  return newest;
}

test.describe('Single dimension authority', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('snapshot restored at a different viewport width is not garbled', async ({ page }) => {
    test.setTimeout(60000);
    // `cat` echoes stdin, so we can seed authoritative, recognizable content the
    // server's headless terminal knows about and later restore it.
    const sid = await createSession(page, 'cat', []);
    // The pane must be mounted on a positive grid before the snapshot spy wraps onSnapshot and
    // before anything reads a dim — a state, not a delay.
    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      return !!(s && s.term && s.term.cols > 0 && s.term.rows > 0);
    }, sid);
    await installSnapshotDimSpy(page);

    const MARKER = 'DIM_AUTHORITY_PROMPT_LINE';
    await page.evaluate((args) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: args.id, data: args.text + '\n' }));
    }, { id: sid, text: MARKER });
    await waitForTerminalOutput(page, MARKER, { sessionId: sid });
    // Settle: writer flushed, initial fit + resize settled, server fp == client. Held as the
    // pane's own convergence condition (grid == proposed fit, no geometry claim outstanding —
    // the idiom of unified-history-scroll.spec.js:122), not as a 2.5 s delay.
    await expect.poll(() => page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const fit = s && s.fitAddon && s.fitAddon.proposeDimensions();
      return !!(fit && s.term && s.term.rows === Math.floor(fit.rows)
        && s.term.cols === Math.floor(fit.cols) && !s._terminalGeometryClaimAwaitingV2);
    }, sid), { message: 'the pane grid never converged on its fit before the resize' }).toBe(true);

    const before = await getTerminalText(page, sid);
    expect(before).toContain(MARKER);
    const dimsBefore = await getTerminalDimensions(page, sid);
    expect(dimsBefore && dimsBefore.cols > 0).toBeTruthy();

    // RESIZE the viewport to a clearly different (narrower) width. This drives a
    // fit → resize → handleResize on the server, keeping BOTH the PTY and the
    // headless terminal at the new client dims.
    await resizeViewport(page, 760, 900);
    // Wait for the client's own fit to land at the new width — the very state the next
    // assertion reads (dimsAfterResize.cols !== dimsBefore.cols) — instead of sleeping out
    // the fit debounce.
    await page.waitForFunction((args) => {
      const s = window._ctmState.sessions.get(args.id);
      return !!s?.term && s.term.cols !== args.cols;
    }, { id: sid, cols: dimsBefore.cols });

    const dimsAfterResize = await getTerminalDimensions(page, sid);
    expect(dimsAfterResize && dimsAfterResize.cols > 0).toBeTruthy();
    // The terminal grid actually changed width (the viewport change took effect).
    expect(dimsAfterResize.cols).not.toBe(dimsBefore.cols);

    // Trigger a fresh reconcile at the (new) client dims. The server serializes
    // the headless terminal at exactly these dims — never a foreign width.
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const cols = s && s.term ? s.term.cols : 80;
      const rows = s && s.term ? s.term.rows : 24;
      window._ctmState.ws.send(JSON.stringify({ type: 'reconcile', id, cols, rows }));
    }, sid);

    // Within a reconcile round-trip the restored content must be coherent.
    await page.waitForFunction((args) => {
      const s = window._ctmState.sessions.get(args.id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes(args.text)) return true;
      }
      return false;
    }, { id: sid, text: MARKER });

    const after = await getTerminalText(page, sid);
    // Content intact and coherent — the marker is present, unbroken.
    expect(after).toContain(MARKER);
    // Every row that shows the marker must show the WHOLE token on ONE line — a
    // foreign-width replay would wrap/split it across rows, garbling the prompt.
    // (`cat` legitimately renders the marker twice: tty echo + stdout echo; both
    // copies must be unbroken.) No row may contain a partial token.
    const markerLines = after.split('\n').filter(l => l.includes(MARKER));
    expect(markerLines.length).toBeGreaterThanOrEqual(1);
    for (const l of markerLines) {
      expect(l.trim()).toBe(MARKER);
    }
    // A garbled wrap would leave an orphan fragment on a line that DOESN'T have
    // the full marker. Assert there is no such fragment.
    const tokenHead = MARKER.slice(0, 8);
    const fragmentLines = after.split('\n').filter(l => l.includes(tokenHead) && !l.includes(MARKER));
    expect(fragmentLines.length).toBe(0);

    // Single dimension authority: the snapshot the client APPLIED carries the
    // client's own grid width — never a foreign width.
    const dimsFinal = await getTerminalDimensions(page, sid);
    const snap = await lastNonInterimSnapDims(page, sid);
    expect(snap).not.toBeNull();
    expect(snap.ptyCols).toBe(dimsFinal.cols);
    expect(snap.ptyRows).toBe(dimsFinal.rows);

    try { await screenshotTerminal(page, sid); } catch {}
  });

  test('rapid resize during output heals without manual reflow', async ({ page }) => {
    test.setTimeout(60000);
    // Stream output continuously while the viewport width changes repeatedly.
    // With single dimension authority, the content must settle coherently with
    // NO manual reflow — the server keeps the PTY + headless terminal at the
    // client's dims and serializes snapshots/fingerprints at those dims.
    const sid = await createSession(page, 'bash', [
      '-c',
      'i=0; while true; do i=$((i+1)); echo "STREAM_LINE_$i ............"; sleep 0.2; done',
    ]);
    await waitForTerminalOutput(page, 'STREAM_LINE_1', { sessionId: sid });
    await installSnapshotDimSpy(page);
    // Start the storm from a pane the client has already fitted and the server acknowledged
    // (same convergence condition as the first test), not from an 800 ms delay.
    await expect.poll(() => page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const fit = s && s.fitAddon && s.fitAddon.proposeDimensions();
      return !!(fit && s.term && s.term.rows === Math.floor(fit.rows)
        && s.term.cols === Math.floor(fit.cols) && !s._terminalGeometryClaimAwaitingV2);
    }, sid), { message: 'the pane grid never converged on its fit before the resize storm' }).toBe(true);

    const beforeStorm = newestCompleteStreamLine(await getTerminalText(page, sid));

    // Rapidly resize across several distinct widths WHILE output streams. Each viewport change
    // is held for a paint (two animation frames, the repo's frame barrier) rather than 250 ms.
    const widths = [820, 1180, 700, 1320, 960];
    for (const w of widths) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    // Stop the noise with an ORDERED-EVENT barrier: wait until streaming has continued past
    // the storm with a token painted whole on one row — the state the assertions below read —
    // rather than sleeping out a 2.5 s settle window.
    await expect.poll(async () => newestCompleteStreamLine(await getTerminalText(page, sid)), {
      message: 'streaming never resumed with a complete token after the resize storm',
    }).toBeGreaterThan(beforeStorm);

    // The content must be coherent: STREAM lines present, not garbled. We assert
    // that recent stream lines render unbroken (each on its own line, no mid-line
    // wrap artifacts that would split the recognizable token).
    const text = await getTerminalText(page, sid);
    const streamLines = text.split('\n').filter(l => /STREAM_LINE_\d+/.test(l));
    expect(streamLines.length).toBeGreaterThan(0);
    // Each rendered STREAM token sits on a single line with its trailing dots —
    // a foreign-width replay would wrap/truncate it. The line is short (~30 cols)
    // so it never legitimately wraps at any of our test widths.
    for (const l of streamLines.slice(-5)) {
      expect(l).toMatch(/STREAM_LINE_\d+ \.+/);
    }

    // Client term width settled to a positive, finite grid. (We do NOT assert
    // ptyCols === term.cols here: under continuous streaming the term can be
    // re-fit a hair after the last snapshot was serialized, so an exact equality
    // is racy. The deterministic ptyCols == term.cols guarantee is covered by the
    // first test, which reconciles from a quiescent state. Here we only require
    // that any applied snapshot carried a sane, client-sized grid — never a
    // degenerate/foreign width such as 0 or NaN.)
    const dimsFinal = await getTerminalDimensions(page, sid);
    expect(dimsFinal && dimsFinal.cols > 0).toBeTruthy();
    const snap = await lastNonInterimSnapDims(page, sid);
    if (snap) {
      expect(Number.isFinite(snap.ptyCols) && snap.ptyCols > 0).toBeTruthy();
      expect(Number.isFinite(snap.ptyRows) && snap.ptyRows > 0).toBeTruthy();
    }

    // Stop the streamer so cleanup is quick.
    await page.evaluate((id) => {
      try { window._ctmState.ws.send(JSON.stringify({ type: 'input', id, data: '\x03' })); } catch {}
    }, sid);

    try { await screenshotTerminal(page, sid); } catch {}
  });
});
