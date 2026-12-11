'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

test.describe('Conversation monotonic history', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installConversationV4Mock(page);
  });

  test('bounded refreshes retain live and older rows while reporting progress', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'browser-monotonic-history';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1000px;height:500px;position:relative;';
      const view = createConversationView(sid);
      view.style.cssText += ';display:flex;height:500px;width:100%;';
      host.appendChild(view);
      document.getElementById('terminal-area').appendChild(host);

      const message = (id, role, text, index) => ({
        id,
        role,
        text,
        parentUuid: `parent-${id}`,
        timestamp: new Date(1770000000000 + index * 1000).toISOString(),
      });
      const initial = [
        message('m-1', 'user', 'Initial prompt', 1),
        message('m-2', 'assistant', 'Initial response', 2),
      ];
      const live = message('m-3', 'assistant', 'Live response still awaiting durability', 3);
      const final = message('m-4', 'assistant', 'Durable final summary', 4);
      // Contract v4 pages: one whole turn; a syncing page is the importer being behind (the client's
      // catch-up ladder), a ready page the durable truth.
      const pages = [
        window.__v4.page(initial, { status: 'ready', maxRowId: 2 }),
        window.__v4.page(initial, { status: 'syncing', maxRowId: 2 }),
        window.__v4.page([...initial, live, final], { status: 'ready', maxRowId: 4 }),
      ];
      const realFetch = window.fetch.bind(window);
      let request = 0;
      // The second page is held by a deferred this test resolves explicitly: "mid-refresh" then is
      // a real interleaving (the client stays in its refreshing phase until the release below),
      // never a 120 ms stub delay that says nothing about which phase the client is in.
      let releaseSecondPage = () => {};
      const secondPageGate = new Promise((resolve) => { releaseSecondPage = resolve; });
      window.fetch = async (url, options) => {
        if (!String(url || '').includes('/api/session/messages')) return realFetch(url, options);
        const body = pages[Math.min(request, pages.length - 1)];
        request += 1;
        if (request === 2) await secondPageGate;
        return window.__v4.response(body);
      };

      const transcript = () => view.textContent || '';
      try {
        await _primeConversationView(sid, view, { force: true });
        handleStreamMessage({
          type: 'stream-event',
          sessionId: sid,
          ctmSessionId: sid,
          eventType: 'assistant',
          revision: 3,
          data: { ...live, type: 'assistant', revision: 3 },
          timestamp: live.timestamp,
        });

        const refresh = _primeConversationView(sid, view, { force: true, fresh: true });
        // Wait on exactly the state the `during` snapshot reads — the refreshing banner,
        // aria-busy, and the two rows the mid-refresh claim is about (the stream row above is
        // committed by the render coordinator, so its presence is itself asynchronous) — instead
        // of sleeping 30 ms. The second page fetch is held open above, so that state persists
        // until the explicit release below; the wait is event-bound (a DOM mutation), no clock.
        // 'refreshing' still derives the "Checking for newer messages..."
        // message (conversation-loading-state.js, unchanged), but its PRESENTATION is now the delayed
        // overlay pill, not an in-flow banner -- so the mid-refresh wait reads the state itself.
        await new Promise((resolve) => {
          const refreshed = () => view.getAttribute('aria-busy') === 'true'
            && view.dataset.historyState === 'refreshing'
            && transcript().includes('Initial response')
            && transcript().includes('Live response still awaiting durability');
          if (refreshed()) return resolve();
          const observer = new MutationObserver(() => {
            if (!refreshed()) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(view, { childList: true, subtree: true, characterData: true, attributes: true });
        });
        const during = {
          initial: transcript().includes('Initial response'),
          live: transcript().includes('Live response still awaiting durability'),
          status: view.dataset.historyState || '',
          busy: view.getAttribute('aria-busy'),
        };
        releaseSecondPage();
        await refresh;
        const afterBounded = {
          initial: transcript().includes('Initial response'),
          live: transcript().includes('Live response still awaiting durability'),
          status: view._ctmConversationChrome?.querySelector('.conversation-history-banner')?.textContent || '',
        };

        await _primeConversationView(sid, view, { force: true, fresh: true });
        const afterDurable = {
          initial: transcript().includes('Initial response'),
          live: transcript().includes('Live response still awaiting durability'),
          final: transcript().includes('Durable final summary'),
          promptCount: view.querySelectorAll('.prompt-turn').length,
          // The turn CARD's header carries an answer preview of the same
          // text (CSS-hidden while the turn is expanded), so read the ANSWER BODY: the merged run is
          // what must not duplicate a row.
          answerText: view.querySelector('.prompt-turn .prompt-turn-response')?.textContent || '',
          diagnostics: CTMConversationDiagnostics.get(sid),
        };
        return { during, afterBounded, afterDurable, requests: request };
      } finally {
        window.fetch = realFetch;
        _resetPrimingState(sid);
        host.remove();
      }
    });

    expect(result.during).toMatchObject({ initial: true, live: true, busy: 'true' });
    expect(result.during.status).toBe('refreshing');
    expect(result.afterBounded).toMatchObject({ initial: true, live: true });
    expect(result.afterBounded.status).toContain('History is delayed. Retrying in');
    expect(result.afterDurable).toMatchObject({ initial: true, live: true, final: true });
    // The live row survived the stale (syncing) page and the durable page then carried it: one
    // turn, one copy of each row's text, no provisional turn left behind.
    expect(result.afterDurable.promptCount).toBe(1);
    expect(result.afterDurable.answerText.split('Live response still awaiting durability').length - 1).toBe(1);
    expect(result.afterDurable.diagnostics).toMatchObject({ provisionalCount: 0, residentTurnCount: 1 });
    expect(result.requests).toBe(3);
  });
});
