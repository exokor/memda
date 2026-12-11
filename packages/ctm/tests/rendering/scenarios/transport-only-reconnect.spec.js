'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('transport-only reconnect', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('a real socket close reconnects in place, inventories once, and recovers input without manifest or navigation', async ({ page }) => {
    test.setTimeout(60_000);
    const ready = '===TRANSPORT_RECONNECT_READY===';
    const echo = '===TRANSPORT_RECONNECT_ECHO===';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write('${ready}\\n'); process.stdin.on('data', (chunk) => process.stdout.write('${echo}' + chunk)); setInterval(() => {}, 60_000);`],
    { readyText: ready });

    const before = await page.evaluate((id) => {
      const session = window._ctmState.sessions.get(id);
      window.__transportOnlyReconnectBeforeTerm = session?.term;
      window.__transportOnlyReconnectBeforeBuffer = session?.term?.buffer?.active;
      return {
        href: location.href,
        generation: Number(window._ctmState._socketGeneration || 0),
      };
    }, sessionId);

    await page.evaluate(() => {
      const sends = window.__transportOnlyReconnectSends = [];
      const original = WebSocket.prototype.send;
      WebSocket.prototype.send = function transportOnlyReconnectSend(payload) {
        sends.push({ payload: String(payload), stack: new Error().stack });
        return original.call(this, payload);
      };
      const ws = window._ctmState.ws;
      ws.close(4000, 'test-real-close');
    });

    // No explicit deadline: a page wait without a `timeout` option runs under this test's own
    // timeout (`test.setTimeout(60_000)` above) and ends on the reconnect state it names.
    await page.waitForFunction(({ id, generation }) => {
      const state = window._ctmState;
      const session = state.sessions.get(id);
      return state.ws?.readyState === WebSocket.OPEN
        && state.ws._ctmHelloReceived === true
        && state._transportState === 'READY'
        && Number(state._socketGeneration || 0) > generation
        && session?.term
        && session._terminalBootstrapPending === false
        && Number(session._terminalRouteBootstrapSocketGeneration || 0) === Number(state._socketGeneration || 0)
        && Number(session._stateSyncSequenceSocketGeneration || 0) === Number(state._socketGeneration || 0);
    }, { id: sessionId, generation: before.generation });

    const after = await page.evaluate((id) => {
      const state = window._ctmState;
      const session = state.sessions.get(id);
      const hiddenModal = Array.from(document.querySelectorAll('#reconnect-overlay, [role="dialog"]')).every((node) => {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0;
      });
      return {
        href: location.href,
        sameTerm: session.term === window.__transportOnlyReconnectBeforeTerm,
        sameBuffer: session.term.buffer.active === window.__transportOnlyReconnectBeforeBuffer,
        sends: window.__transportOnlyReconnectSends || [],
        hiddenModal,
      };
    }, sessionId);

    expect(after.href).toBe(before.href);
    expect(after.hiddenModal).toBe(true);
    expect(after.sends.filter((send) => send.payload.includes('terminal-activate') || send.payload.includes('terminal-geometry'))).toEqual([]);
    expect(after.sends.filter((send) => send.payload.includes('"type":"session-inventory"'))).toHaveLength(1);
    expect(after.sends.filter((send) => send.payload.includes('"type":"terminal-bootstrap-ack"'))).toHaveLength(1);

    await page.evaluate((id) => {
      const session = window._ctmState.sessions.get(id);
      session.term.focus();
    }, sessionId);
    await page.keyboard.type('ok\n');
    try {
      // The echo of the post-reconnect keystroke is the state; `waitForTerminalOutput` defaults to no
      // deadline (helpers/terminal-helpers.js:688 `timeout = 0`), so the test timeout bounds it.
      await waitForTerminalOutput(page, `${echo}ok`, { sessionId });
    } catch (error) {
      const debug = await page.evaluate((id) => {
        const session = window._ctmState.sessions.get(id);
        const rows = session?.term?.buffer?.active;
        const text = Array.from({ length: rows?.length || 0 }, (_, index) => (
          rows.getLine(index)?.translateToString(true) || ''
        )).join('\n');
        return {
          text,
          disableStdin: !!session?.term?.options?.disableStdin,
          ownership: session?._terminalInputOwnership || null,
          frame: window._ctmGetTerminalFrameState?.(id) || null,
          sends: (window.__transportOnlyReconnectSends || [])
            .map(entry => entry.payload)
            .filter(payload => /\"type\":\"(?:input|nack|frame-receipt|keyframe-req)\"/.test(payload)),
        };
      }, sessionId);
      throw new Error(`${error.message}; reconnect-debug=${JSON.stringify(debug)}`);
    }
  });
});
