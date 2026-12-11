// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Terminal input routing', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('session click activation is synchronous to avoid paste-to-previous-tab races', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const oldActivateTab = window.activateTab;
      const calls = [];
      window.activateTab = (id) => {
        calls.push({ id, at: performance.now() });
        window._ctmState.activeTab = id;
      };
      try {
        sessionItemClick('target-session', {});
        const immediate = calls.slice();
        // sessionItemClick calls activateTab synchronously (no deferred second
        // call) — one flushed macrotask tick is enough to prove no later,
        // racy re-activation happens, without a blind 300ms sleep.
        await new Promise(resolve => setTimeout(resolve, 0));
        return { immediate, afterDelay: calls.slice(), activeTab: window._ctmState.activeTab };
      } finally {
        window.activateTab = oldActivateTab;
      }
    });

    expect(result.immediate.map(c => c.id)).toEqual(['target-session']);
    expect(result.afterDelay.map(c => c.id)).toEqual(['target-session']);
    expect(result.activeTab).toBe('target-session');
  });

  test('input from a hidden inactive terminal is not forwarded to the server', async ({ page }) => {
    const result = await page.evaluate(() => {
      const oldSend = window._ctmState.ws.send.bind(window._ctmState.ws);
      const sent = [];
      const makeSession = (id) => {
        const container = document.createElement('div');
        container.id = 'term-' + id;
        document.body.appendChild(container);
        return {
          _id: id,
          id,
          // Admission (_terminalInputOwnershipForSession) needs transport route evidence;
          // a live session carries it from its bootstrap, so the fake one must too.
          _terminalRouteBootstrapSocketGeneration: Number(window._ctmState._socketGeneration || 0),
          container,
          writer: {
            queue: '',
            scheduled: false,
            followMode: true,
            _userScrollLocked: false,
          },
          term: {
            buffer: { active: { viewportY: 0, baseY: 0, cursorY: 0 } },
            rows: 10,
            refresh() {},
            scrollToBottom() {},
          },
        };
      };

      window._ctmState.ws.send = (payload) => {
        const msg = JSON.parse(payload);
        if (msg.type === 'input') sent.push(msg);
      };

      const oldSession = makeSession('old-session');
      const newSession = makeSession('new-session');
      window._ctmState.sessions.set('old-session', oldSession);
      window._ctmState.sessions.set('new-session', newSession);

      try {
        window._ctmState.activeTab = 'new-session';
        _forwardTerminalInput('old-session', 'x', { feed: false });
        window._ctmState.activeTab = 'old-session';
        _forwardTerminalInput('old-session', 'y', { feed: false });
        return sent;
      } finally {
        window._ctmState.ws.send = oldSend;
        window._ctmState.sessions.delete('old-session');
        window._ctmState.sessions.delete('new-session');
        oldSession.container.remove();
        newSession.container.remove();
      }
    });

    // The live input frame also carries admission metadata (agentType, inputChannel, interactionId, ...);
    // the routing contract is which session/bytes were forwarded and which were dropped.
    expect(result.map(({ type, id, data }) => ({ type, id, data })))
      .toEqual([{ type: 'input', id: 'old-session', data: 'y' }]);
  });
});
