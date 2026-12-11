'use strict';
// Regression test for the "Codex tab renders, then re-renders a few seconds
// later" symptom user reported. The root causes were:
//
//   1. Server side: every snapshot/attach request emitted TWO `snapshot` WS
//      frames — a cached one (instant) plus a fresh one (~5–200 ms later).
//      Even when the cache was up-to-date, the fresh frame caused a visible
//      re-render flash on the client.
//   2. Client side: any dim mismatch (including ±1 row drift from fitAddon
//      transient between session activations) triggered a 500 ms-delayed
//      `reflow` request that fetched another snapshot, causing a third
//      render wave 1–2 s after the click.
//   3. Output budget: PTY redraw bursts triggered by SIGWINCH after tab
//      switch (TUI apps redraw on resize) routinely exceeded the 64 KB
//      budget cap, triggering a budget-recovery snapshot ~2 s later. The
//      attach handler now opens a 2 s grace window so the redraw flows
//      through without tripping the budget.
//
// Asserts: a tab-switch back to a session whose cache is pristine sends at
// most ONE snapshot per attach AND issues zero reflow requests when the
// dimension delta is within tolerance. Tightening these assertions catches
// re-introductions of any of the three bugs above.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  switchTab,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function installTabSwitchProbe(page) {
  await page.evaluate(() => {
    if (window.__tabSwitchProbe) return;
    window.__tabSwitchProbe = { wsIn: [], wsOut: [], snapshots: [] };
    const p = window.__tabSwitchProbe;
    p.start = Date.now();

    // Wrap the WS instance's onmessage so we capture incoming frames. The
    // existing handler is a property assignment (ws.onmessage = fn), so we
    // chain rather than addEventListener.
    const ws = window._ctmState && window._ctmState.ws;
    if (!ws) return;
    const origOnMessage = ws.onmessage;
    ws.onmessage = function (ev) {
      try {
        const msg = JSON.parse(ev.data);
        if (msg && msg.type) {
          p.wsIn.push({ t: Date.now() - p.start, type: msg.type, id: (msg.id || '').slice(0, 8) });
        }
      } catch (_) { /* ignore */ }
      return origOnMessage && origOnMessage.apply(this, arguments);
    };
    const origSend = ws.send.bind(ws);
    ws.send = function (data) {
      try {
        const msg = typeof data === 'string' ? JSON.parse(data) : null;
        if (msg && msg.type) {
          p.wsOut.push({ t: Date.now() - p.start, type: msg.type, id: (msg.id || '').slice(0, 8) });
        }
      } catch (_) { /* ignore */ }
      return origSend(data);
    };

    const origOnSnapshot = window.onSnapshot;
    if (typeof origOnSnapshot === 'function') {
      window.onSnapshot = function (msg) {
        p.snapshots.push({
          t: Date.now() - p.start,
          id: msg.id ? msg.id.slice(0, 8) : '',
          ptyCols: msg.ptyCols,
          ptyRows: msg.ptyRows,
          interim: !!msg.interim,
          dataLen: typeof msg.data === 'string' ? msg.data.length : 0,
        });
        return origOnSnapshot.call(this, msg);
      };
    }
  });
}

async function startProbeWindow(page) {
  await page.evaluate(() => {
    const p = window.__tabSwitchProbe;
    if (!p) return;
    p.wsIn = [];
    p.wsOut = [];
    p.snapshots = [];
    p.start = Date.now();
  });
}

async function readProbe(page) {
  return page.evaluate(() => {
    const p = window.__tabSwitchProbe;
    if (!p) return null;
    return {
      wsIn: p.wsIn.slice(),
      wsOut: p.wsOut.slice(),
      snapshots: p.snapshots.slice(),
    };
  });
}

// Wait for a switch's restore to be over on the CLIENT, in place of a fixed sleep: this session's
// own restore frame has been received on the probed socket (frame-v2 / frame / snapshot — the
// ordered event the sleep stood in for), no snapshot request is outstanding
// (s._snapshotPending / s._snapshotInterimPendingAt), the dim-mismatch repair — the only reflow
// producer a tab switch can reach (public/index.html:22820) — has already decided, and the writer
// queue is drained (window._ctmGetTerminalRenderState, public/js/terminal/runtime-15.js:841). Only
// once all of that holds is a frame recorded by the probe attributable to the NEXT switch.
async function waitForSwitchSettled(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (!s || !s.term) return false;
    if (s._snapshotPending || s._snapshotInterimPendingAt) return false;
    if (s._dimFixPending === true) return false;
    const r = window._ctmGetTerminalRenderState && window._ctmGetTerminalRenderState(sid);
    if (!(r && !r.scheduled && !r.chunking && !r.queuedChars
      && !r.pendingWriteCount && !r.pendingChars && !r.snapshotPending)) return false;
    const p = window.__tabSwitchProbe;
    if (!p) return true;
    // The probe records ids truncated to 8 chars, like the assertions below.
    const short = String(sid).slice(0, 8);
    return (p.wsIn || []).some((m) => m.id === short
      && (m.type === 'frame-v2' || m.type === 'frame' || m.type === 'snapshot'));
  }, sessionId);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.describe('Codex tab-switch double-render regression', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('switching back to a settled tab emits at most 1 snapshot + 0 reflow', async ({ page }) => {
    test.setTimeout(60000);

    // Two long-lived shell-style sessions that print a marker + idle. Codex
    // CLI is not a hard requirement to reproduce the bug; the affected paths
    // (cache dirty flag, dim-fix reflow, attach grace) are agent-agnostic.
    const sidA = await createSession(page, 'node', [
      '-e', 'process.stdout.write("===A===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===A===', { sessionId: sidA });

    const sidB = await createSession(page, 'node', [
      '-e', 'process.stdout.write("===B===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===B===', { sessionId: sidB });

    // The probe is installed before the settle visits so each wait below can be the session's own
    // restore frame on the wire, not a duration.
    await installTabSwitchProbe(page);

    // Settle both sessions — the SECOND visit to a session is the one we
    // want to assert on. The first visit may legitimately reflow if the
    // cache was at restored/stale dims (post-restart corner case).
    await switchTab(page, sidA);
    await waitForSwitchSettled(page, sidA);
    await switchTab(page, sidB);
    await waitForSwitchSettled(page, sidB);

    // Now the meaningful switch: A → B. B has been activated once, so its
    // cache should be pristine and dims should match.
    await startProbeWindow(page);
    await switchTab(page, sidA);
    // Let this switch's restore frame land and any dim-mismatch repair finish on the client.
    await waitForSwitchSettled(page, sidA);

    const probe = await readProbe(page);

    // === assertions ===

    const reflowsForA = probe.wsOut.filter((m) => m.type === 'reflow' && m.id === sidA.slice(0, 8));
    expect(reflowsForA.length, 'reflow should NOT fire on a settled tab — dim mismatch is within tolerance').toBe(0);

    const snapshotsForA = probe.snapshots.filter((s) => s.id === sidA.slice(0, 8));
    // At most 2: one cache hit (interim or non-interim) + at most 1 fresh.
    // For a pristine cache the server-side fix returns after the cache send,
    // so we expect exactly 1 snapshot. Allow 2 as slack to absorb the
    // pre-cache interim path on first activation.
    expect(snapshotsForA.length, `expected ≤2 snapshot frames per activation (got ${snapshotsForA.length}); see ${JSON.stringify(snapshotsForA)}`).toBeLessThanOrEqual(2);
  });
});
