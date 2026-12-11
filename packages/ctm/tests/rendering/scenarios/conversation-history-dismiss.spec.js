'use strict';

// The conversation history DELAY banner is dismissible.
//
// The catch-up ladder's `slow` state (and its retryAt countdown) used to render a full-width
// banner with only Retry. It is a delay, not a failure, and not user-solvable, so it now carries
// a text `Dismiss` button. Dismissing hides it for the current delay episode WITHOUT cancelling
// the load; a synced page, a rebuilt view, or any failure notice brings it back. The copy says
// "Newest messages" because the ladder fetches the newest rows, not earlier history.
//
// These specs drive the real client with a route-mocked conversation page (the same harness as
// conversation-catchup-refetch.spec.js). The stall is induced deliberately by re-arming the
// ladder at the parked attempt (what the 60 s poll does) — never by waiting 31.5 s.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

// The delay banner text: the ladder fetches the newest rows.
const SLOW_COPY = 'Newest messages are taking longer than expected.';

test.describe('Conversation history delay banner is dismissible', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installConversationV4Mock(page);
  });

  test('Retry and Dismiss show; Dismiss hides the banner without cancelling the load', async ({ page }) => {
    const sid = 'history-dismiss-core';

    const result = await page.evaluate(async ({ sid, slowCopy }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:900px;height:520px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:520px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const msg = (role, text, n) => ({ role, text, parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`, metadata: {} });
      const pageBody = window.__v4.page([msg('user', 'hello there', 1), msg('assistant', 'a synthetic answer', 2)],
        { status: 'ready', maxRowId: 99500 });

      const realFetch = window.fetch.bind(window);
      let convFetches = 0;
      window.fetch = async (url, opts) => {
        if (String(url || '').includes('/api/session/messages') && String(url).includes('conversationContract=4')) {
          convFetches += 1;
          return window.__v4.response(pageBody);
        }
        return realFetch(url, opts);
      };

      const banner = () => convView._ctmConversationChrome?.querySelector('.conversation-history-banner');
      const dismissButton = () => Array.from(banner()?.querySelectorAll('button') || []).find((b) => b.textContent === 'Dismiss');

      try {
        await _primeConversationView(sid, convView, { force: true });
        const token = _streamState._primeToken.get(sid);
        // Deliberately induce the stall the parked 60 s ladder re-presents (attempt past the fast
        // ladder) instead of waiting 31.5 s for it.
        _cancelConversationCatchUp(sid);
        _scheduleConversationCatchUp(sid, convView, token, 99, null, null);

        const shown = {
          text: banner()?.textContent || '',
          buttons: Array.from(banner()?.querySelectorAll('button') || []).map((b) => b.textContent),
          historyState: convView.dataset.historyState,
        };

        dismissButton().click();
        const dismissed = {
          bannerPresent: !!banner(),
          historyState: convView.dataset.historyState,
          dismissFlag: convView.dataset.historyBannerDismissed,
          ladderTimerAlive: !!_conversationCatchUps.get(sid)?.timer,
        };

        // The parked poll re-presents `slow`: a dismissed banner stays hidden.
        _scheduleConversationCatchUp(sid, convView, token, 99, null, null);
        const represented = { bannerPresent: !!banner(), historyState: convView.dataset.historyState };

        return { shown, dismissed, represented, convFetches, slowCopy };
      } finally {
        _cancelConversationCatchUp(sid);
        window.fetch = realFetch;
        host.remove();
      }
    }, { sid, slowCopy: SLOW_COPY });

    console.log('DISMISS CORE RESULT:', JSON.stringify(result));
    expect(result.shown.text).toContain(SLOW_COPY);
    expect(result.shown.buttons).toEqual(['Retry', 'Dismiss']);
    expect(result.shown.historyState).toBe('slow');
    expect(result.dismissed.bannerPresent).toBe(false);
    expect(result.dismissed.historyState).toBe('slow'); // the state (and its fetch) is untouched
    expect(result.dismissed.dismissFlag).toBe('delay');
    expect(result.dismissed.ladderTimerAlive).toBe(true); // the load was not cancelled
    expect(result.represented.bannerPresent).toBe(false); // a re-presented delay stays hidden
    expect(result.represented.historyState).toBe('slow');
  });

  test('a synced page resets the dismissal, and a later stall shows again', async ({ page }) => {
    const sid = 'history-dismiss-reset';

    const result = await page.evaluate(async ({ sid }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:900px;height:520px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:520px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const msg = (role, text, n) => ({ role, text, parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`, metadata: {} });
      const pageBody = window.__v4.page([msg('user', 'hello there', 1), msg('assistant', 'a synthetic answer', 2)],
        { status: 'ready', maxRowId: 99500 });

      const realFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url || '').includes('/api/session/messages') && String(url).includes('conversationContract=4')) {
          return window.__v4.response(pageBody);
        }
        return realFetch(url, opts);
      };

      const banner = () => convView._ctmConversationChrome?.querySelector('.conversation-history-banner');
      const dismissButton = () => Array.from(banner()?.querySelectorAll('button') || []).find((b) => b.textContent === 'Dismiss');

      try {
        await _primeConversationView(sid, convView, { force: true });
        let token = _streamState._primeToken.get(sid);
        _cancelConversationCatchUp(sid);
        _scheduleConversationCatchUp(sid, convView, token, 99, null, null);
        dismissButton().click();
        const afterDismiss = { bannerPresent: !!banner(), flag: convView.dataset.historyBannerDismissed };

        // A page the view treats as synced ends the delay episode and clears the flag.
        await _primeConversationView(sid, convView, { force: true });
        const flagCleared = convView.dataset.historyBannerDismissed === undefined;

        // A later stall therefore shows again.
        token = _streamState._primeToken.get(sid);
        _cancelConversationCatchUp(sid);
        _scheduleConversationCatchUp(sid, convView, token, 99, null, null);
        const reshown = { present: !!banner(), historyState: convView.dataset.historyState };

        // A failure notice (older-failed is an alert) shows even though Dismiss was clicked.
        dismissButton().click();
        _presentConversationLoadingState(sid, convView, { olderFailed: true });
        const failure = { present: !!banner(), text: banner()?.textContent || '', historyState: convView.dataset.historyState };

        return { afterDismiss, flagCleared, reshown, failure };
      } finally {
        _cancelConversationCatchUp(sid);
        window.fetch = realFetch;
        host.remove();
      }
    }, { sid });

    console.log('DISMISS RESET RESULT:', JSON.stringify(result));
    expect(result.afterDismiss.bannerPresent).toBe(false);
    expect(result.afterDismiss.flag).toBe('delay');
    expect(result.flagCleared).toBe(true);
    expect(result.reshown.present).toBe(true);
    expect(result.reshown.historyState).toBe('slow');
    expect(result.failure.present).toBe(true);
    expect(result.failure.historyState).toBe('older-failed');
    expect(result.failure.text).toContain('Older history could not be loaded');
  });

  test('dismissing the delay banner does not move the scroll position', async ({ page }) => {
    const sid = 'history-dismiss-scroll';

    const result = await page.evaluate(async ({ sid }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:900px;height:520px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:300px;width:100%;overflow-y:auto;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const messages = [];
      for (let n = 1; n <= 30; n += 1) {
        messages.push({ role: n % 2 ? 'user' : 'assistant', text: `synthetic line ${n} ${'x'.repeat(120)}`,
          parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`, metadata: {} });
      }
      const pageBody = window.__v4.page(messages, { status: 'ready', maxRowId: 99500 });

      const realFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url || '').includes('/api/session/messages') && String(url).includes('conversationContract=4')) {
          return window.__v4.response(pageBody);
        }
        return realFetch(url, opts);
      };

      try {
        await _primeConversationView(sid, convView, { force: true });
        const token = _streamState._primeToken.get(sid);
        const maxScroll = Math.max(0, convView.scrollHeight - convView.clientHeight);
        convView.scrollTop = Math.min(160, maxScroll);
        const before = convView.scrollTop;

        _cancelConversationCatchUp(sid);
        _scheduleConversationCatchUp(sid, convView, token, 99, null, null);
        const withBanner = convView.scrollTop;

        const dismiss = Array.from(convView._ctmConversationChrome
          .querySelector('.conversation-history-banner').querySelectorAll('button'))
          .find((b) => b.textContent === 'Dismiss');
        dismiss.click();
        const after = convView.scrollTop;

        return { before, withBanner, after, maxScroll };
      } finally {
        _cancelConversationCatchUp(sid);
        window.fetch = realFetch;
        host.remove();
      }
    }, { sid });

    console.log('DISMISS SCROLL RESULT:', JSON.stringify(result));
    expect(result.maxScroll).toBeGreaterThan(0); // the fixture actually scrolls
    expect(result.before).toBeGreaterThan(0);
    expect(result.after).toBe(result.withBanner); // Dismiss is scroll-neutral…
    expect(result.after).toBe(result.before); // …and lands back on the reader's position
  });
});
