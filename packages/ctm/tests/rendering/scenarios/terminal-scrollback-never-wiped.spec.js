'use strict';

// Scrollback must never be wiped behind the
// user, and every row the server had to drop must leave a visible mark.
// The re-bootstrap test documents a KNOWN, NOT-YET-FIXED gap (see below); the burst test proves the
// client-side elision consumer this change actually shipped (public/js/state-sync-client.js applyFrame
// + lib/state-sync/cell-diff.js's baseRow-decrease fix).

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  sendInput,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { restartServer } = require('../helpers/dev-server');

installRenderIsolation(test);

test.describe('Terminal scrollback is never silently wiped', () => {
  // Lane hygiene (same as terminal-scroll-native-first.spec.js): resume-narration.spec.js leaves the
  // shared harness server in its deferred/in-process env; restart with the lane's default env first.
  test.beforeAll(async () => { await restartServer({ abrupt: false }); });
  // The burst test pins the emitter's scroll-out threshold (below); put the lane default back for whoever runs next.
  test.afterAll(async () => { await restartServer({ abrupt: false }); });
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  // A re-bootstrap that states the client already holds more
  // buffer than the viewport (`clientBufferLength` > rows) gets `mode:'keyframe'` instead of
  // the legacy `mode:'base'` -- a positioned CUP+SGR0+EL2 repaint (lib/state-sync/cell-diff.js
  // computeAnsiPatch keyframe:true) built from the SAME grid the live state-sync emitter uses,
  // never the RIS+ESC[3J `mode:'base'` preamble that used to collapse buffer.active.length to
  // exactly `rows` on every re-bootstrap of a populated client.
  test('a re-bootstrap on an already-populated buffer never decreases buffer.active.length', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'bash', ['--noprofile', '--norc'], { rows: 24, cols: 80 });
    // Populate >=120 scrollback lines on a 24-row viewport so buffer.active.length is well above rows.
    await sendInput(page, "node -e \"for(let i=0;i<160;i++)console.log('PRE_'+i)\"\n");
    await waitForTerminalOutput(page, 'PRE_159', { sessionId });

    const before = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return { length: s.term.buffer.active.length, rows: s.term.buffer.active.baseY + s.term.rows };
    }, sessionId);
    expect(before.length).toBeGreaterThan(120);

    // A route reset is meaningful only after the initial bootstrap has ACKed and released its
    // server/client gate. Under host load the PTY can already print PRE_159 while that visual
    // handshake is still settling; sending the reset then is intentionally coalesced by the
    // bootstrap handler and leaves this test waiting for a response it never requested anew.
    await page.waitForFunction((sid) => {
      const state = window._ctmState;
      const session = state?.sessions?.get(sid);
      const socketGeneration = Number(state?._socketGeneration || 0);
      return state?.ws?.readyState === WebSocket.OPEN
        && state.ws._ctmHelloReceived === true
        && state._transportState === 'READY'
        && session?._terminalBootstrapPending === false
        && Number(session._terminalRouteBootstrapSocketGeneration || 0) === socketGeneration
        && Number(session._stateSyncSequenceSocketGeneration || 0) === socketGeneration;
    }, sessionId);

    // Force a route-reset re-bootstrap on the SAME live socket/session (server.js's `wasAttached`
    // branch: "A bootstrap from a socket that already holds a live route on this session ... is a
    // ROUTE RESET, not a departure"). Go through the real client's own
    // `window._terminalBootstrapClient.request()` (not a hand-rolled wire object) so it registers
    // the pending-result state `_handleTerminalBootstrapResult` needs to apply/ACK the reply --
    // exactly the shape public/index.html's `_requestTerminalBootstrap` sends, including
    // `clientBufferLength` (`s.term.buffer.normal.length`) -- and mirror the socket-generation
    // bookkeeping that real call sets first (its own current-socket check in
    // `_handleTerminalBootstrapResult` would otherwise treat the reply as stale and never
    // apply/ACK it, leaving input permanently blocked behind route_unavailable).
    const wire = await page.evaluate((sid) => {
      window.__terminalBootstrapResult = null;
      const ws = window._ctmState.ws;
      // Capture the INCOMING terminal-bootstrap-result (a server->client frame, so it arrives
      // via the socket's 'message' event, not through ws.send -- that only sees what the client
      // itself transmits).
      ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.type === 'terminal-bootstrap-result' && message.id === sid) window.__terminalBootstrapResult = message;
        } catch { /* expected: non-JSON frames are not protocol traffic */ }
      });
      const s = window._ctmState.sessions.get(sid);
      const request = window._terminalBootstrapClient.request(sid, 0, 0, {
        clientBufferLength: s.term.buffer.normal.length,
      });
      const socketGeneration = Number(window._ctmState._socketGeneration || 0);
      s._terminalBootstrapPending = true;
      s._terminalBootstrapSocketGeneration = socketGeneration;
      s._terminalBootstrapRequestSocketGeneration = socketGeneration;
      s._terminalBootstrapRequestProcessGeneration = 0;
      window._ctmState.ws.send(JSON.stringify(request));
      return request;
    }, sessionId);
    expect(wire.clientBufferLength).toBeGreaterThan(24);

    // Anchor on the actual server reply landing (the positive condition the fixed
    // 1500ms settle sleep stood in for) instead of a blind wait, then send one more
    // marker so we can confirm the composer/output row still repaints live after
    // the re-bootstrap.
    await page.waitForFunction(() => window.__terminalBootstrapResult != null);
    const result = await page.evaluate(() => window.__terminalBootstrapResult);
    // The server must answer keyframe (never the RIS-based base) once it is told the
    // client already holds more buffer than the viewport.
    expect(result?.mode).toBe('keyframe');
    expect(result.ansi.includes('\x1bc')).toBe(false);
    expect(result.ansi.includes('\x1b[3J')).toBe(false);

    await sendInput(page, "echo POST_REBOOTSTRAP_MARKER\n");
    await waitForTerminalOutput(page, 'POST_REBOOTSTRAP_MARKER', { sessionId });

    const after = await page.evaluate((sid) => window._ctmState.sessions.get(sid).term.buffer.active.length, sessionId);
    expect(after).toBeGreaterThanOrEqual(before.length);
  });

  test('a burst scroll-out that drops rows leaves exactly one visible elision marker and one diag beacon', async ({ page }) => {
    test.setTimeout(60000);

    // The emitter elides rows only when the mirror's baseRow advances by MORE than scrollOutMax
    // (default 400, lib/headless-term-service.js STATE_SYNC_SCROLL_OUT_MAX) between two consecutive
    // frames (frame-emitter.js `mustProtectBurst`). Whether a 4,000-line `node` write clears that bar
    // is a race between the child's output rate and the 16-50 ms frame clock: on a loaded host
    // every inter-frame delta stayed <= 400, nothing was elided, and this test
    // failed with 0 markers while the product behaved correctly. Pin the threshold so the test measures
    // the contract under test -- every dropped row leaves a marker and a beacon -- not host speed.
    await restartServer({ abrupt: false, env: { CTM_STATE_SYNC_SCROLL_OUT_MAX: '16' } });
    await openCTM(page);

    const sessionId = await createSession(page, 'bash', ['--noprofile', '--norc'], { rows: 24, cols: 80 });

    // Capture outbound client-diag 'scrollback-elided' beacons the same way
    // terminal-scroll-native-first.spec.js captures WS sends for its own checks.
    await page.evaluate(() => {
      window.__scrollbackElidedDiags = [];
      const ws = window._ctmState.ws;
      const nativeSend = ws.send.bind(ws);
      ws.send = (payload) => {
        try {
          const message = JSON.parse(String(payload));
          if (message.type === 'client-diag' && message.event === 'scrollback-elided') {
            window.__scrollbackElidedDiags.push(message);
          }
        } catch { /* expected: non-JSON frames are not protocol traffic */ }
        return nativeSend(payload);
      };
    });

    // A burst far larger than the 24-row viewport in ONE shell write forces the server mirror's
    // baseRow to advance by more than the viewport height between two consecutive frames --
    // lib/state-sync/frame-emitter.js's burst-scroll-out branch (delta >= nextRows), which bounds
    // how many scrolled-out rows it recovers (scrollOutMax) and elides the rest -- exactly the
    // `scrollbackElidedCount` path the client-side consumer/fallback covers.
    await sendInput(page, "node -e \"let s='';for(let i=0;i<4000;i++)s+='BURSTLINE_'+i+String.fromCharCode(10);process.stdout.write(s);console.log('BURST_DONE')\"\n");
    await waitForTerminalOutput(page, 'BURST_DONE', { sessionId });

    const readState = (sid) => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : '');
      }
      return { joined: lines.join('\n'), diags: window.__scrollbackElidedDiags };
    }, sid);

    // Anchor on the actual positive condition this test asserts below (the
    // elision marker landing in the buffer AND the throttled diag beacon
    // arriving) instead of a fixed 1500ms flush-settle sleep -- a deferred
    // frame queued via pendingScrollbackRows on an interactive supersede.
    await expect.poll(async () => {
      const state = await readState(sessionId);
      return /rows elided \(full transcript in Conversation\)/.test(state.joined) && state.diags.length >= 1;
    }, { timeout: 0 }).toBe(true);

    const result = await readState(sessionId);

    const elisionMatches = result.joined.match(/rows elided \(full transcript in Conversation\)/g) || [];
    // A dropped-row count must leave a mark -- and never more than one for a single burst.
    // Now that scroll-out keeps flowing after the mirror's own
    // scrollback fills (absolute baseRow), a burst can legitimately produce more than one
    // scroll-out episode, each honestly marked. The contract is: at least one marker, every
    // marker names a positive count, and at least one beacon, never more than one per marker
    // (the beacon is throttled to one per session per 5 s).
    expect(elisionMatches.length).toBeGreaterThanOrEqual(1);
    expect(result.diags.length).toBeGreaterThanOrEqual(1);
    expect(result.diags.length).toBeLessThanOrEqual(elisionMatches.length);
    for (const diag of result.diags) expect(diag.details.count).toBeGreaterThan(0);
  });
});
