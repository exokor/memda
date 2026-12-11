'use strict';

// Regression: while the durable importer is behind, the conversation page is served
// STALE (catchingUp:true) and is missing the newest message — typically a turn's FINAL
// summary. The server queues a catch-up import, but the client primed the stale page once
// and never re-fetched, so the final summary stayed missing until a manual reload (which
// re-served stale if the import was still behind). The fix: when a primed conversation page
// is catchingUp, poll until it serves fresh, then re-render — so the final message appears
// on its own once the background import catches up.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

test.describe('Conversation catch-up re-fetch', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installConversationV4Mock(page);
  });

  test('a stale (catchingUp) conversation page auto-refreshes to show the final summary', async ({ page }) => {
    const sid = 'catchup-refetch';
    const FINAL = 'The final summary of this turn — it should appear once the import catches up.';
    const hostSelector = `.term-container[data-session-id="${sid}"]`;

    const afterPrime = await page.evaluate(async ({ sid, finalText }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1000px;height:400px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:400px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const msg = (role, text, n) => ({ role, text, parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`,
        metadata: role === 'assistant' ? { usage: { output_tokens: 50 }, model: 'claude-opus-4-8' } : {} });
      const baseMsgs = [ msg('user', 'do the thing', 1), msg('assistant', 'Working on it now.', 2) ];
      const freshMsgs = baseMsgs.concat([ msg('assistant', finalText, 3) ]);
      const mkPage = (messages, catchingUp) => window.__v4.page(messages, { status: catchingUp ? 'syncing' : 'ready' });

      // Override fetch: 1st conversation page = stale (missing FINAL), later = fresh (with FINAL).
      const realFetch = window.fetch.bind(window);
      let convFetches = 0;
      window.__catchupProbe = { host, realFetch, fetches: () => convFetches };
      window.fetch = async (url, opts) => {
        const u = String(url || '');
        if (u.includes('/api/session/messages') && u.includes('conversationContract=4')) {
          convFetches += 1;
          const stale = convFetches === 1; // first serve is catching up
          return window.__v4.response(mkPage(stale ? baseMsgs : freshMsgs, stale));
        }
        return realFetch(url, opts);
      };

      await _primeConversationView(sid, convView, { force: true });
      return (convView.textContent || '').includes(finalText);
    }, { sid, finalText: FINAL });

    // The catch-up re-fetch re-renders the fresh page. Wait on the rendered summary —
    // the state the assertions below read — instead of polling on a clock; a
    // re-render that never happens fails at this test's own timeout.
    await expect(page.locator(hostSelector)).toContainText(FINAL);

    const result = await page.evaluate(({ selector, finalText }) => {
      const host = document.querySelector(selector);
      const out = { appeared: (host?.textContent || '').includes(finalText), convFetches: window.__catchupProbe.fetches() };
      // This case's own cleanup, as the in-page `finally` used to do.
      window.fetch = window.__catchupProbe.realFetch;
      window.__catchupProbe.host.remove();
      delete window.__catchupProbe;
      return out;
    }, { selector: hostSelector, finalText: FINAL });

    console.log('CATCHUP RESULT:', JSON.stringify({ afterPrime, ...result }));
    // The stale prime renders without the final summary…
    expect(afterPrime).toBe(false);
    // …but the client re-fetches once the page is fresh and the final summary appears.
    expect(result.appeared).toBe(true);
    expect(result.convFetches).toBeGreaterThan(1);
  });

  test('a conversation-updated push kicks the pending catch-up immediately (no ladder wait)', async ({ page }) => {
    const sid = 'catchup-push-kick';
    const FINAL = 'Pushed final summary — should render on the conversation-updated push.';
    const hostSelector = `.term-container[data-session-id="${sid}"]`;

    const probe = await page.evaluate(async ({ sid, finalText }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1000px;height:400px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:400px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const msg = (role, text, n) => ({ role, text, parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`,
        metadata: role === 'assistant' ? { usage: { output_tokens: 50 }, model: 'claude-opus-4-8' } : {} });
      const baseMsgs = [ msg('user', 'do the thing', 1), msg('assistant', 'Working on it now.', 2) ];
      const freshMsgs = baseMsgs.concat([ msg('assistant', finalText, 3) ]);
      const mkPage = (messages, catchingUp) => window.__v4.page(messages, { status: catchingUp ? 'syncing' : 'ready' });

      const realFetch = window.fetch.bind(window);
      let convFetches = 0;
      window.__catchupProbe = { host, realFetch, fetches: () => convFetches };
      window.fetch = async (url, opts) => {
        const u = String(url || '');
        if (u.includes('/api/session/messages') && u.includes('conversationContract=4')) {
          convFetches += 1;
          const stale = convFetches === 1;
          return window.__v4.response(mkPage(stale ? baseMsgs : freshMsgs, stale));
        }
        return realFetch(url, opts);
      };

      await _primeConversationView(sid, convView, { force: true });
      // The stale prime armed the fallback ladder (first delay 3000ms). The push must CLEAR
      // that armed timer and fetch now — the structural proof of "no ladder wait" that
      // replaces the elapsed-time bound this case carried.
      const ladder = _conversationCatchUps.get(sid);
      const ladderArmed = !!ladder?.timer;
      handleStreamMessage({ type: 'conversation-updated', ctmSessionId: sid, inserted: 1, timestamp: Date.now() });
      const ladderClearedByPush = !!ladder && ladder.timer === null;
      return { ladderArmed, ladderClearedByPush };
    }, { sid, finalText: FINAL });

    // The pushed re-fetch renders the summary — the state the assertions below read.
    await expect(page.locator(hostSelector)).toContainText(FINAL);

    const result = await page.evaluate(({ selector, finalText }) => {
      const host = document.querySelector(selector);
      const out = { appeared: (host?.textContent || '').includes(finalText), convFetches: window.__catchupProbe.fetches() };
      window.fetch = window.__catchupProbe.realFetch;
      window.__catchupProbe.host.remove();
      delete window.__catchupProbe;
      return out;
    }, { selector: hostSelector, finalText: FINAL });

    console.log('CATCHUP PUSH RESULT:', JSON.stringify({ ...probe, ...result }));
    expect(result.appeared).toBe(true);
    expect(probe.ladderArmed).toBe(true); // the stale prime armed the timeline ladder…
    expect(probe.ladderClearedByPush).toBe(true); // …and the push cancelled it instead of riding it
    expect(result.convFetches).toBe(2); // prime + the pushed refetch, no ladder polls
  });

  // The root cause: the real `conversation-updated` push carries a
  // `rowHwm.projectionEpoch` (>=2), while a v4 page's rowHwm carries none. Before the
  // fix the page's absent epoch was coerced to 0, so `_conversationRowHwmBehind` was
  // true for every push and the ladder re-armed forever — 31.5 s later the `slow`
  // banner ("Earlier history is taking longer than expected.") appeared on a view that
  // already had the pushed row. The comparison must fall back to the global row id.
  test('a push HWM with a projection epoch does not re-arm the ladder when the page has the pushed row', async ({ page }) => {
    const sid = 'catchup-epoch-equal';
    const PUSHED_ROW_ID = 99500;

    const result = await page.evaluate(async ({ sid, pushedRowId }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1000px;height:400px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:400px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const msg = (role, text, n) => ({ role, text, parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`, metadata: {} });
      // The page already contains the pushed row: its real rowHwm has NO projectionEpoch.
      const pageBody = window.__v4.page([msg('user', 'hello', 1), msg('assistant', 'the pushed row is here', 2)],
        { status: 'ready', maxRowId: pushedRowId });

      const realFetch = window.fetch.bind(window);
      let convFetches = 0;
      window.fetch = async (url, opts) => {
        const u = String(url || '');
        if (u.includes('/api/session/messages') && u.includes('conversationContract=4')) {
          convFetches += 1;
          return window.__v4.response(pageBody);
        }
        return realFetch(url, opts);
      };
      try {
        await _primeConversationView(sid, convView, { force: true });
        const afterPrime = { fetches: convFetches, hasEntry: _conversationCatchUps.has(sid) };
        // The real push shape: rowHwm with an epoch the page never reports.
        handleStreamMessage({
          type: 'conversation-updated', ctmSessionId: sid, inserted: 0, timestamp: Date.now(),
          rowHwm: { maxRowId: pushedRowId, projectionEpoch: 2, rowCount: 410 },
        });
        const banner = convView._ctmConversationChrome?.querySelector('.conversation-history-banner');
        return {
          afterPrime,
          fetchesAfterPush: convFetches,
          ladderEntry: !!_conversationCatchUps.get(sid),
          bannerText: banner?.textContent || '',
          historyState: convView.dataset.historyState,
        };
      } finally {
        _cancelConversationCatchUp(sid);
        window.fetch = realFetch;
        host.remove();
      }
    }, { sid, pushedRowId: PUSHED_ROW_ID });

    console.log('CATCHUP EPOCH-EQUAL RESULT:', JSON.stringify(result));
    expect(result.afterPrime.hasEntry).toBe(false); // a fresh page arms nothing
    expect(result.fetchesAfterPush).toBe(1); // the push did NOT trigger a refetch…
    expect(result.ladderEntry).toBe(false); // …and did NOT re-arm the ladder
    expect(result.historyState).not.toBe('slow'); // so no slow banner can appear
    expect(result.bannerText).toBe('');
  });

  // The control for the test above: an epoch-less page still re-fetches when the pushed
  // row id is genuinely ahead — the fallback comparison did not disable the push path.
  test('a push HWM whose row id advanced still re-fetches (the fallback comparison is live)', async ({ page }) => {
    const sid = 'catchup-epoch-advanced';
    const hostSelector = `.term-container[data-session-id="${sid}"]`;

    const result = await page.evaluate(async ({ sid }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1000px;height:400px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:400px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const msg = (role, text, n) => ({ role, text, parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`, metadata: {} });
      const pageBody = window.__v4.page([msg('user', 'hi', 1), msg('assistant', 'existing answer', 2)],
        { status: 'ready', maxRowId: 99500 });

      const realFetch = window.fetch.bind(window);
      let convFetches = 0;
      window.__epochAdvanceProbe = { host, realFetch, fetches: () => convFetches };
      window.fetch = async (url, opts) => {
        const u = String(url || '');
        if (u.includes('/api/session/messages') && u.includes('conversationContract=4')) {
          convFetches += 1;
          return window.__v4.response(pageBody);
        }
        return realFetch(url, opts);
      };
      await _primeConversationView(sid, convView, { force: true });
      const afterPrime = convFetches;
      handleStreamMessage({
        type: 'conversation-updated', ctmSessionId: sid, inserted: 1, timestamp: Date.now(),
        rowHwm: { maxRowId: 99501, projectionEpoch: 2, rowCount: 411 },
      });
      return { afterPrime };
    }, { sid });

    // The pushed refetch lands as a second conversation read (default hang guard, like the
    // other waits in this file — never a shortened explicit deadline).
    await page.waitForFunction(() => window.__epochAdvanceProbe.fetches() >= 2);

    const after = await page.evaluate(({ selector }) => {
      const host = document.querySelector(selector);
      const out = { convFetches: window.__epochAdvanceProbe.fetches(), hasCatchUpEntry: _conversationCatchUps.has('catchup-epoch-advanced') };
      _cancelConversationCatchUp('catchup-epoch-advanced');
      window.fetch = window.__epochAdvanceProbe.realFetch;
      window.__epochAdvanceProbe.host.remove();
      delete window.__epochAdvanceProbe;
      return out;
    }, { selector: hostSelector });

    console.log('CATCHUP EPOCH-ADVANCE RESULT:', JSON.stringify({ ...result, ...after }));
    expect(result.afterPrime).toBe(1);
    expect(after.convFetches).toBeGreaterThanOrEqual(2); // a genuinely-newer pushed row still refetches
  });

  test('catch-up reconciliation preserves turn and message disclosure state', async ({ page }) => {
    const sid = 'catchup-preserves-disclosure';
    const viewSelector = `.term-container[data-session-id="${sid}"] .conversation-view`;

    const before = await page.evaluate(async ({ sid }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1000px;height:500px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:500px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const messages = [
        {
          role: 'user',
          text: 'Keep this prompt expanded while history catches up.',
          parentUuid: 'disclosure-user',
          timestamp: '2026-07-21T10:00:00Z',
          id: 'disclosure-message-1',
        },
        {
          role: 'assistant',
          text: `Long response that must stay expanded. ${'detail '.repeat(260)}`,
          parentUuid: 'disclosure-assistant',
          timestamp: '2026-07-21T10:00:01Z',
          id: 'disclosure-message-2',
        },
      ];
      const pageBody = (catchingUp) => window.__v4.page(window.__catchupDisclosure.addFinalResponse ? messages.concat([{
        role: 'assistant',
        text: 'New durable response content arrived without resetting disclosure.',
        timestamp: '2026-07-21T10:00:02Z',
        id: 'disclosure-message-3',
      }]) : messages, { status: catchingUp ? 'syncing' : 'ready' });

      const realFetch = window.fetch.bind(window);
      let convFetches = 0;
      window.__catchupDisclosure = { addFinalResponse: false, host, realFetch, initialTurn: null, fetches: () => convFetches };
      window.fetch = async (url, opts) => {
        if (String(url || '').includes('/api/session/messages')) {
          convFetches += 1;
          return window.__v4.response(pageBody(convFetches === 1));
        }
        return realFetch(url, opts);
      };

      await _primeConversationView(sid, convView, { force: true });
      const initialTurn = convView.querySelector('[data-turn-id="turn-disclosure-message-1"]');
      // The latest (only) turn opens by default, so this toggle is the owner's
      // explicit CLOSE. The state records it and the catch-up re-render must honour it (state stays false).
      initialTurn.querySelector('.prompt-turn-header').click();
      const initialExpand = initialTurn.querySelector('.msg-expand');
      initialExpand.click();
      const initialText = initialExpand.previousElementSibling;
      window.__catchupDisclosure.initialTurn = initialTurn;
      const before = {
        turnExpanded: initialTurn.classList.contains('expanded'),
        messageExpanded: !initialText.classList.contains('collapsed'),
        buttonText: initialExpand.textContent,
      };

      handleStreamMessage({
        type: 'conversation-updated',
        ctmSessionId: sid,
        sessionId: sid,
        inserted: 0,
        timestamp: Date.now(),
      });
      return before;
    }, { sid });

    // The pushed re-fetch reconciles and re-renders, and `syncing` flips back to '0' only
    // after that reconciled render has landed — the event this case used to out-wait with a
    // poll. The fetch count proves the render came from the pushed re-fetch.
    await page.waitForFunction((selector) => {
      const view = document.querySelector(selector);
      return !!view && view.dataset.syncing === '0' && window.__catchupDisclosure.fetches() >= 2;
    }, viewSelector);

    const result = await page.evaluate(async ({ sid, selector, before }) => {
      const probe = window.__catchupDisclosure;
      const convView = document.querySelector(selector);
      const refreshedTurn = convView.querySelector('[data-turn-id="turn-disclosure-message-1"]');
      const refreshedExpand = refreshedTurn.querySelector('.msg-expand');
      const refreshedText = refreshedExpand.previousElementSibling;
      const after = {
        turnExpanded: refreshedTurn.classList.contains('expanded'),
        messageExpanded: !refreshedText.classList.contains('collapsed'),
        buttonText: refreshedExpand.textContent,
      };

      probe.addFinalResponse = true;
      await _primeConversationView(sid, convView, { force: true });
      const updatedTurn = convView.querySelector('[data-turn-id="turn-disclosure-message-1"]');
      const updatedExpand = updatedTurn.querySelector('.msg-expand');
      const updatedText = updatedExpand.previousElementSibling;
      const out = {
        before,
        after,
        afterContentChange: {
          turnExpanded: updatedTurn.classList.contains('expanded'),
          messageExpanded: !updatedText.classList.contains('collapsed'),
          buttonText: updatedExpand.textContent,
        },
        convFetches: probe.fetches(),
        sameTurnNode: refreshedTurn === probe.initialTurn,
        replacedForContentChange: updatedTurn !== refreshedTurn,
        hasNewContent: updatedTurn.textContent.includes('New durable response content arrived'),
      };
      _resetPrimingState(sid);
      window.fetch = probe.realFetch;
      probe.host.remove();
      delete window.__catchupDisclosure;
      return out;
    }, { sid, selector: viewSelector, before });

    expect(result.before).toEqual({
      turnExpanded: false,
      messageExpanded: true,
      buttonText: 'Show less',
    });
    expect(result.after).toEqual(result.before);
    expect(result.afterContentChange).toEqual(result.before);
    expect(result.convFetches).toBe(3);
    expect(result.sameTurnNode).toBe(true);
    expect(result.replacedForContentChange).toBe(true);
    expect(result.hasNewContent).toBe(true);
  });

  test('a fresh conversation page is NOT re-fetched (no catch-up poll when not stale)', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'no-catchup-when-fresh';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1000px;height:400px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.cssText += ';display:flex;height:400px;width:100%;';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const ts = (n) => new Date(1765000000000 + n * 1000).toISOString();
      const msg = (role, text, n) => ({ role, text, parentUuid: `pu-${n}`, timestamp: ts(n), id: `m-${n}`, metadata: {} });
      const freshPage = window.__v4.page([msg('user', 'hi', 1), msg('assistant', 'all done', 2)], { status: 'ready' });

      const realFetch = window.fetch.bind(window);
      let convFetches = 0;
      window.fetch = async (url, opts) => {
        const u = String(url || '');
        if (u.includes('/api/session/messages') && u.includes('conversationContract=4')) {
          convFetches += 1;
          return window.__v4.response(freshPage);
        }
        return realFetch(url, opts);
      };
      try {
        await _primeConversationView(sid, convView, { force: true });
        // Prove the absence by mechanism: a fresh page must never arm the catch-up
        // ladder timer at all, rather than blindly outwaiting the first ladder delay.
        return { convFetches, hasCatchUpTimer: !!_conversationCatchUps.get(sid)?.timer };
      } finally {
        _cancelConversationCatchUp(sid);
        window.fetch = realFetch;
        host.remove();
      }
    });
    console.log('NO-CATCHUP RESULT:', JSON.stringify(result));
    expect(result.convFetches).toBe(1); // primed once, no poll
    expect(result.hasCatchUpTimer).toBe(false); // no catch-up timer armed for a fresh page
  });

  test('a deferred page shows loading status and retries automatically', async ({ page }) => {
    const sid = 'conversation-deferred-retry';
    const hostSelector = `.term-container[data-session-id="${sid}"]`;

    const loading = await page.evaluate(async ({ sid }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);
      const realFetch = window.fetch.bind(window);
      let fetches = 0;
      window.__catchupDeferred = { host, realFetch, fetches: () => fetches };
      window.fetch = async (url, opts) => {
        if (String(url || '').includes('/api/session/messages')) {
          fetches += 1;
          if (fetches === 1) {
            return new Response(JSON.stringify({ error: 'deferred', reason: 'pool_saturated' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
            });
          }
          return window.__v4.response(window.__v4.page(
            [{ role: 'user', text: 'Recovered conversation history', timestamp: '2026-07-21T00:00:00Z' }], { status: 'ready' }));
        }
        return realFetch(url, opts);
      };
      await _primeConversationView(sid, convView, { force: true });
      return convView._ctmConversationChrome?.querySelector('.conversation-history-banner')?.textContent || '';
    }, { sid });

    // The automatic retry renders the recovered page and clears the loading banner: wait on
    // that rendered state (the one the assertions read), never on a delay.
    await page.waitForFunction((selector) => {
      const host = document.querySelector(selector);
      return !!host
        && (host.textContent || '').includes('Recovered conversation history')
        && !host.querySelector('.conversation-history-banner');
    }, hostSelector);

    const result = await page.evaluate(({ sid, selector }) => {
      const host = document.querySelector(selector);
      const convView = host.querySelector('.conversation-view');
      const out = {
        recovered: (convView.textContent || '').includes('Recovered conversation history'),
        bannerRemaining: !!host.querySelector('.conversation-history-banner'),
        fetches: window.__catchupDeferred.fetches(),
      };
      _cancelConversationCatchUp(sid);
      window.fetch = window.__catchupDeferred.realFetch;
      window.__catchupDeferred.host.remove();
      delete window.__catchupDeferred;
      return out;
    }, { sid, selector: hostSelector });

    expect(loading).toContain('Loading history');
    expect(result.recovered).toBe(true);
    expect(result.bannerRemaining).toBe(false);
    expect(result.fetches).toBe(2);
  });

  test('a hard failure keeps an explicit manual retry path', async ({ page }) => {
    const sid = 'conversation-hard-error-retry';
    const hostSelector = `.term-container[data-session-id="${sid}"]`;

    const before = await page.evaluate(async ({ sid }) => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);
      const realFetch = window.fetch.bind(window);
      let fetches = 0;
      window.__catchupHardError = { host, realFetch, fetches: () => fetches };
      window.fetch = async (url, opts) => {
        if (String(url || '').includes('/api/session/messages')) {
          fetches += 1;
          if (fetches === 1) return new Response('{}', { status: 500 });
          return window.__v4.response(window.__v4.page([
            { role: 'user', text: 'Manual retry prompt', timestamp: '2026-07-21T00:00:00Z' },
            { role: 'assistant', text: 'Manual retry recovered history', timestamp: '2026-07-21T00:00:01Z' },
          ], { status: 'ready' }));
        }
        return realFetch(url, opts);
      };
      await _primeConversationView(sid, convView, { force: true });
      const banner = convView._ctmConversationChrome?.querySelector('.conversation-history-banner');
      const bannerText = banner?.textContent || '';
      banner?.querySelector('button')?.click();
      return bannerText;
    }, { sid });

    // The manual retry's fetch renders the recovered history: wait on that rendered state,
    // the one the assertions below read, instead of polling on a clock.
    await expect(page.locator(hostSelector)).toContainText('Manual retry recovered history');

    const result = await page.evaluate(({ selector }) => {
      const host = document.querySelector(selector);
      const convView = host.querySelector('.conversation-view');
      const out = {
        recovered: (convView.textContent || '').includes('Manual retry recovered history'),
        fetches: window.__catchupHardError.fetches(),
      };
      window.fetch = window.__catchupHardError.realFetch;
      window.__catchupHardError.host.remove();
      delete window.__catchupHardError;
      return out;
    }, { selector: hostSelector });

    expect(before).toContain('Conversation history could not be loaded');
    expect(before).toContain('Retry');
    expect(result.recovered).toBe(true);
    expect(result.fetches).toBe(2);
  });

  test('a deferred candidate outranks an earlier empty candidate', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'conversation-candidate-precedence';
      const previous = state.sessions.get(sid);
      state.sessions.set(sid, { id: sid, meta: { agentSessionIds: ['provider-candidate'] } });
      const realFetch = window.fetch.bind(window);
      const requests = [];
      // Scoped to the conversation read: this case counts the two candidate requests the
      // precedence rule is about. A page-wide stub also answers (and here would 503) the
      // root-readiness fan-out `/api/instance/workspace-bindings`, which would be recorded
      // too and inflate `requests` past the two conversation candidates (root-readiness-actions.js).
      window.fetch = async (url, opts) => {
        if (!String(url).includes('/api/session/messages')) return realFetch(url, opts);
        requests.push(String(url));
        if (String(url).includes(`id=${sid}`)) {
          return new Response(JSON.stringify({ messages: [], total: 0 }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ deferred: true }), {
          status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
        });
      };
      try {
        await _fetchConversationPage(sid, {});
        return { code: '', requests };
      } catch (error) {
        return { code: error?.code || '', requests };
      } finally {
        window.fetch = realFetch;
        if (previous) state.sessions.set(sid, previous);
        else state.sessions.delete(sid);
      }
    });
    expect(result.requests).toHaveLength(2);
    expect(result.code).toBe('CTM_CONVERSATION_HISTORY_DEFERRED');
  });

  test('a hung history candidate aborts at its deadline', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'conversation-fetch-timeout';
      const realFetch = window.fetch.bind(window);
      // The hung candidate settles ONLY through the deadline's own abort (the mock rejects
      // on nothing else), so an abort observed here is the deadline firing.
      let abortedByDeadline = false;
      window.fetch = (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          abortedByDeadline = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
      try {
        await _fetchConversationPage(sid, { timeoutMs: 40 });
        return { code: '', abortedByDeadline };
      } catch (error) {
        // `code` is assigned only on the internal timer's abort path (stream-view.js:5187-5195):
        // an owner-signal abort rethrows the fetch error instead. No owner signal is passed here,
        // so the deadline — not an elapsed-time bound — is what this case proves.
        return { code: error?.code || '', abortedByDeadline };
      } finally {
        window.fetch = realFetch;
      }
    });
    expect(result.abortedByDeadline).toBe(true);
    expect(result.code).toBe('CTM_CONVERSATION_HISTORY_TIMEOUT');
  });

  test('wake-end redrive preserves the dirty event HWM', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = 'conversation-wake-dirty';
      const previous = state.sessions.get(sid);
      const previousActive = state.activeTab;
      const previousKick = window._kickConversationCatchUp;
      const previousRefresh = window.refreshStreamSubscriptionForSession;
      const wakeEvent = { type: 'conversation-updated', ctmSessionId: sid,
        rowHwm: { projectionEpoch: 9, maxRowId: 123 } };
      const session = { id: sid, _wakeStreamDirty: wakeEvent };
      const calls = [];
      state.sessions.set(sid, session);
      state.activeTab = sid;
      window._kickConversationCatchUp = (id, event) => calls.push({ kind: 'kick', id, event });
      window.refreshStreamSubscriptionForSession = (id) => {
        calls.push({ kind: 'refresh', id });
        return true;
      };
      try {
        _redriveWakeDirtyStreams();
        return { calls, dirty: session._wakeStreamDirty };
      } finally {
        window._kickConversationCatchUp = previousKick;
        window.refreshStreamSubscriptionForSession = previousRefresh;
        state.activeTab = previousActive;
        if (previous) state.sessions.set(sid, previous);
        else state.sessions.delete(sid);
      }
    });
    expect(result.calls[0]).toEqual(expect.objectContaining({
      kind: 'kick',
      id: 'conversation-wake-dirty',
      event: expect.objectContaining({ rowHwm: { projectionEpoch: 9, maxRowId: 123 } }),
    }));
    expect(result.calls[1]).toEqual({ kind: 'refresh', id: 'conversation-wake-dirty' });
    expect(result.dirty).toBe(false);
  });
});
