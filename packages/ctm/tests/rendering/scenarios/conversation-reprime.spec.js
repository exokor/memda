'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { buildConversationV4Page } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

test.describe('Conversation tab activation', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    // A fresh dev instance lands on the Setup nav panel, which overlays the synthetic
    // term-containers these tests inject into #terminal-area and swallows their clicks.
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
  });

  test('view switch is compact and keeps session actions as a separate menu', async ({ page }) => {
    const result = await page.evaluate(() => {
      const sid = 'browser-view-toggle-compact';
      const area = document.getElementById('terminal-area');
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'display:flex;flex-direction:column;width:720px;height:320px;position:relative;';

      window._ctmState.sessions.set(sid, {
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sid));

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'Terminal placeholder';
      xterm.style.cssText = 'display:block;flex:1;';

      const conv = createConversationView(sid);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conv);
      area.appendChild(container);

      const toggle = toolbar.querySelector('.stream-view-toggle');
      const controls = toolbar.querySelector('.stream-view-controls');
      const terminalBtn = toolbar.querySelector('.toggle-terminal');
      const conversationBtn = toolbar.querySelector('.toggle-conversation');
      const exportMenu = toolbar.querySelector('.stream-export-menu');
      const inactiveConversationLabel = conversationBtn.querySelector('.stream-view-label');
      const exportTrigger = exportMenu.querySelector('.stream-export-trigger');
      const before = {
        controlsTag: controls.tagName,
        toggleHasExport: !!toggle.querySelector('.stream-export-menu'),
        exportIsSibling: exportMenu.parentElement === controls,
        terminalPressed: terminalBtn.getAttribute('aria-pressed'),
        conversationPressed: conversationBtn.getAttribute('aria-pressed'),
        terminalWidth: terminalBtn.getBoundingClientRect().width,
        conversationWidth: conversationBtn.getBoundingClientRect().width,
        inactiveConversationLabelWidth: inactiveConversationLabel.getBoundingClientRect().width,
        exportLabel: exportTrigger.getAttribute('aria-label'),
      };

      exportTrigger.click();
      const exportOpen = {
        expanded: exportTrigger.getAttribute('aria-expanded'),
        open: exportMenu.classList.contains('open'),
        itemCount: exportMenu.querySelectorAll('.stream-export-item').length,
      };
      document.body.click();
      const exportClosed = {
        expanded: exportTrigger.getAttribute('aria-expanded'),
        open: exportMenu.classList.contains('open'),
      };

      setSessionView(sid, 'conversation');
      const activeConversationLabel = conversationBtn.querySelector('.stream-view-label');
      return {
        before,
        exportOpen,
        exportClosed,
        after: {
          activeView: _streamState.activeView.get(sid),
          terminalPressed: terminalBtn.getAttribute('aria-pressed'),
          conversationPressed: conversationBtn.getAttribute('aria-pressed'),
          terminalWidth: terminalBtn.getBoundingClientRect().width,
          conversationWidth: conversationBtn.getBoundingClientRect().width,
          activeConversationLabelWidth: activeConversationLabel.getBoundingClientRect().width,
          convDisplay: getComputedStyle(conv).display,
          xtermDisplay: getComputedStyle(xterm).display,
        },
      };
    });

    expect(result.before).toMatchObject({
      controlsTag: 'DIV',
      toggleHasExport: false,
      exportIsSibling: true,
      terminalPressed: 'true',
      conversationPressed: 'false',
      exportLabel: 'Session actions',
    });
    expect(result.before.terminalWidth).toBeGreaterThan(30);
    expect(result.before.conversationWidth).toBeGreaterThan(40);
    expect(result.before.inactiveConversationLabelWidth).toBeGreaterThan(20);
    expect(result.exportOpen).toMatchObject({ expanded: 'true', open: true });
    expect(result.exportOpen.itemCount).toBeGreaterThanOrEqual(14);
    expect(result.exportClosed).toEqual({
      expanded: 'false',
      open: false,
    });
    expect(result.after).toMatchObject({
      activeView: 'conversation',
      terminalPressed: 'false',
      conversationPressed: 'true',
      convDisplay: 'flex',
      xtermDisplay: 'none',
    });
    expect(result.after.terminalWidth).toBeGreaterThan(30);
    expect(result.after.conversationWidth).toBeGreaterThan(40);
    expect(result.after.activeConversationLabelWidth).toBeGreaterThan(20);
  });

  test('session activation follows the current Terminal or Conversation view preference', async ({ page }) => {
    await page.route('**/api/session/messages**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page([], { status: 'ready' })),
      });
    });

    const result = await page.evaluate(() => {
      function mountSession(sid) {
        const area = document.getElementById('terminal-area');
        const container = document.createElement('div');
        container.className = 'term-container';
        container.dataset.sessionId = sid;
        container.style.cssText = 'display:flex;flex-direction:column;width:760px;height:360px;position:relative;';

        window._ctmState.sessions.set(sid, {
          id: sid,
          container,
          meta: { cmd: 'codex' },
          term: { focus() {} },
        });

        const toolbar = document.createElement('div');
        toolbar.className = 'session-toolbar';
        toolbar.appendChild(createViewToggle(sid));

        const xterm = document.createElement('div');
        xterm.className = 'xterm';
        xterm.textContent = `Terminal placeholder for ${sid}`;
        xterm.style.cssText = 'display:block;flex:1;background:#050505;color:#eee;padding:12px;';

        const conv = createConversationView(sid);
        container.appendChild(toolbar);
        container.appendChild(xterm);
        container.appendChild(conv);
        area.appendChild(container);

        return container;
      }

      const first = mountSession('browser-view-pref-first');
      const second = mountSession('browser-view-pref-second');
      const third = mountSession('browser-view-pref-third');
      first.classList.add('active');
      window._ctmState.activeTab = 'browser-view-pref-first';

      setSessionView('browser-view-pref-first', 'conversation');
      const appliedConversation = _syncSessionViewModeOnActivation('browser-view-pref-second');
      const preferredAfterConversation = getPreferredSessionView();
      const secondSnapshot = snapshot(second);

      setSessionView('browser-view-pref-second', 'terminal');
      // The preference is the ACTIVE tab's view: the user is now on the second session.
      window._ctmState.activeTab = 'browser-view-pref-second';
      const appliedTerminal = _syncSessionViewModeOnActivation('browser-view-pref-third');

      function snapshot(root) {
        const xterm = root.querySelector('.xterm');
        const conv = root.querySelector('.conversation-view');
        return {
          activeView: _streamState.activeView.get(root.dataset.sessionId),
          xtermDisplay: getComputedStyle(xterm).display,
          convDisplay: getComputedStyle(conv).display,
          terminalPressed: root.querySelector('.toggle-terminal').getAttribute('aria-pressed'),
          conversationPressed: root.querySelector('.toggle-conversation').getAttribute('aria-pressed'),
        };
      }

      return {
        afterConversationPreference: {
          preferred: preferredAfterConversation,
          applied: appliedConversation,
          second: secondSnapshot,
        },
        afterTerminalPreference: {
          preferred: getPreferredSessionView(),
          applied: appliedTerminal,
          third: snapshot(third),
        },
      };
    });

    expect(result.afterConversationPreference).toMatchObject({
      preferred: 'conversation',
      applied: 'conversation',
      second: {
        activeView: 'conversation',
        xtermDisplay: 'none',
        convDisplay: 'flex',
        terminalPressed: 'false',
        conversationPressed: 'true',
      },
    });
    expect(result.afterTerminalPreference).toMatchObject({
      preferred: 'terminal',
      applied: 'terminal',
      third: {
        activeView: 'terminal',
        convDisplay: 'none',
        terminalPressed: 'true',
        conversationPressed: 'false',
      },
    });
  });

  test('shows loading feedback until delayed conversation history arrives', async ({ page }) => {
    let messageFetches = 0;
    let resolveFetchStarted;
    let resolveFetch;
    const fetchStarted = new Promise(resolve => { resolveFetchStarted = resolve; });
    const releaseFetch = new Promise(resolve => { resolveFetch = resolve; });

    await page.route('**/api/session/messages**', async (route) => {
      messageFetches += 1;
      resolveFetchStarted();
      await releaseFetch;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page([
            {
              role: 'user',
              text: 'Delayed browser conversation prompt',
              parentUuid: 'browser-loading-user',
              timestamp: '2026-05-02T12:30:00Z',
            },
            {
              role: 'assistant',
              text: 'Delayed browser conversation reply',
              parentUuid: 'browser-loading-assistant',
              timestamp: '2026-05-02T12:30:01Z',
            },
          ], { status: 'ready' })),
      });
    });

    await page.evaluate(() => {
      const sid = 'browser-conversation-loading';
      const area = document.getElementById('terminal-area');
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';

      window._ctmState.sessions.set(sid, {
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sid));

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'Terminal placeholder';
      xterm.style.cssText = 'display:block;flex:1;background:#050505;color:#eee;padding:12px;';

      const conv = createConversationView(sid);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conv);
      area.appendChild(container);

    });

    const root = page.locator('.term-container[data-session-id="browser-conversation-loading"]');
    const conversation = root.locator('.conversation-view');
    await root.locator('.toggle-conversation').click();
    await fetchStarted;

    await expect(root.locator('.conversation-state-loading')).toBeVisible();
    await expect(root.locator('.conversation-state-loading')).toContainText('Loading conversation history...');
    await expect(conversation).toHaveAttribute('aria-busy', 'true');
    await expect(conversation.locator('.prompt-turn[data-message-id="browser-loading-user"]')).toHaveCount(0);

    resolveFetch();
    await expect(root.locator('.conversation-state-loading')).toHaveCount(0);
    await expect(conversation).toHaveAttribute('aria-busy', 'false');
    const loadedTurn = conversation.locator('.prompt-turn[data-message-id="browser-loading-user"]');
    await expect(loadedTurn).toBeVisible();
    // The latest turn opens by default (older turns stay collapsed).
    await expect(loadedTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(loadedTurn).toContainText('Delayed browser conversation reply');
    expect(messageFetches).toBe(1);
  });

  test('loading-only chrome cannot pin a windowed conversation above its rendered tail', async ({ page }) => {
    const sid = 'browser-conversation-loading-tail';
    const messages = Array.from({ length: 200 }, (_, index) => ({
      id: 'browser-loading-tail-' + index,
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: index % 2 === 0
        ? 'Browser loading-tail prompt ' + (index / 2 + 1)
        : 'Browser loading-tail reply ' + ((index + 1) / 2),
      timestamp: '2026-09-13T20:'
        + String(Math.floor(index / 60)).padStart(2, '0')
        + ':' + String(index % 60).padStart(2, '0') + 'Z',
    }));
    await page.route('**/api/session/messages**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page(messages, { status: 'ready' })),
      });
    });

    await page.evaluate((sessionId) => {
      const area = document.getElementById('terminal-area');
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sessionId;
      container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';

      window._ctmState.sessions.set(sessionId, {
        id: sessionId,
        container,
        meta: { cmd: 'claude' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sessionId));
      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.style.cssText = 'display:block;flex:1;';
      const conversation = createConversationView(sessionId);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conversation);
      area.appendChild(container);
    }, sid);

    const root = page.locator('.term-container[data-session-id="' + sid + '"]');
    const conversation = root.locator('.conversation-view');
    await page.evaluate((sessionId) => {
      setSessionView(sessionId, 'conversation', { force: true });
    }, sid);
    await expect(conversation).toHaveAttribute('data-prime-phase', 'idle');

    // There is no estimated-height spacer above the turns any more. What a
    // re-prime must still prove is that the view lands at the BOTTOM of real
    // content, with the older-lane sentinel (1px) as the turn list's first child.
    const metrics = await conversation.evaluate((view) => {
      const structure = view._ctmConversationStructure;
      const turns = Array.from(view.querySelectorAll('.prompt-turn'));
      return {
        clientHeight: view.clientHeight,
        firstChildClass: structure.turnList.children[0]?.className || null,
        sentinelHeight: structure.olderSentinel.offsetHeight,
        gapSpacerCount: document.querySelectorAll('.conversation-gap').length,
        remaining: view.scrollHeight - view.scrollTop - view.clientHeight,
        scrollTop: view.scrollTop,
        turnCount: turns.length,
      };
    });

    expect(metrics.firstChildClass).toBe('conversation-older-sentinel');
    expect(metrics.sentinelHeight).toBeLessThanOrEqual(2);
    expect(metrics.gapSpacerCount).toBe(0);
    expect(metrics.scrollTop).toBeGreaterThan(0);
    expect(metrics.remaining).toBeLessThanOrEqual(1);
    expect(metrics.turnCount).toBeGreaterThan(0);
  });

  test('first Conversation click re-primes a recreated empty view', async ({ page }) => {
    let messageFetches = 0;
    await page.route('**/api/session/messages**', async (route) => {
      messageFetches += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page([
            {
              role: 'user',
              text: 'Browser first-click conversation prompt',
              parentUuid: 'browser-user',
              timestamp: '2026-05-02T12:00:00Z',
            },
            {
              role: 'assistant',
              text: 'Browser first-click conversation reply',
              parentUuid: 'browser-assistant',
              timestamp: '2026-05-02T12:00:01Z',
            },
          ], { status: 'ready' })),
      });
    });

    const setup = await page.evaluate(async () => {
      const sid = 'browser-conversation-reprime';
      const area = document.getElementById('terminal-area');

      const oldContainer = document.createElement('div');
      oldContainer.className = 'term-container';
      oldContainer.dataset.sessionId = sid;
      const oldView = createConversationView(sid);
      // A view primes only while it is on screen (a hidden surface suspends by design).
      oldView.style.display = 'flex';
      oldContainer.appendChild(oldView);
      area.appendChild(oldContainer);
      await _primeConversationView(sid, oldView);
      oldContainer.remove();

      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';

      window._ctmState.sessions.set(sid, {
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sid));

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'Terminal placeholder';
      xterm.style.cssText = 'display:block;flex:1;background:#050505;color:#eee;padding:12px;';

      const conv = createConversationView(sid);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conv);
      area.appendChild(container);


      return {
        primedBeforeClick: _streamState._primed.get(sid) === true,
        oldWasTarget: _streamState._primedTarget.get(sid) === oldView,
        newChildrenBeforeClick: conv.querySelectorAll('.prompt-turn').length,
      };
    });

    expect(setup).toEqual({
      primedBeforeClick: true,
      oldWasTarget: true,
      newChildrenBeforeClick: 0,
    });

    await page.locator('.term-container[data-session-id="browser-conversation-reprime"] .toggle-conversation').click();
    await page.waitForFunction(() => {
      const root = document.querySelector('.term-container[data-session-id="browser-conversation-reprime"]');
      const conv = root && root.querySelector('.conversation-view');
      return !!(conv && conv.querySelector('[data-message-id="browser-user"]'));
    });

    const result = await page.evaluate(() => {
      const sid = 'browser-conversation-reprime';
      const root = document.querySelector(`.term-container[data-session-id="${sid}"]`);
      const conv = root.querySelector('.conversation-view');
      const xterm = root.querySelector('.xterm');
      return {
        activeView: _streamState.activeView.get(sid),
        convDisplay: getComputedStyle(conv).display,
        xtermDisplay: getComputedStyle(xterm).display,
        childCount: conv.children.length,
        hasUser: !!conv.querySelector('[data-message-id="browser-user"]'),
        hasAssistant: !!conv.querySelector('[data-message-id="browser-assistant"]'),
        primedTargetIsNew: _streamState._primedTarget.get(sid) === conv,
      };
    });

    expect(result).toMatchObject({
      activeView: 'conversation',
      convDisplay: 'flex',
      xtermDisplay: 'none',
      hasUser: true,
      hasAssistant: true,
      primedTargetIsNew: true,
    });
    expect(result.childCount).toBeGreaterThan(0);
    expect(messageFetches).toBeGreaterThanOrEqual(2);
  });

  test('Conversation toggle reuses an already-primed view: no second backend fetch, no forced reparse', async ({ page }) => {
    let messageFetches = 0;
    const urls = [];
    await page.route('**/api/session/messages**', async (route) => {
      messageFetches += 1;
      urls.push(route.request().url());
      const label = messageFetches === 1 ? 'Old' : 'Fresh';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page([
            {
              role: 'user',
              text: `${label} browser conversation prompt`,
              parentUuid: `${label.toLowerCase()}-browser-user`,
              timestamp: '2026-05-02T12:00:00Z',
            },
          ], { status: 'ready' })),
      });
    });

    await page.evaluate(() => {
      const sid = 'browser-conversation-force-refresh';
      const area = document.getElementById('terminal-area');
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';

      window._ctmState.sessions.set(sid, {
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sid));

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'Terminal placeholder';
      xterm.style.cssText = 'display:block;flex:1;background:#050505;color:#eee;padding:12px;';

      const conv = createConversationView(sid);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conv);
      area.appendChild(container);

    });

    const root = page.locator('.term-container[data-session-id="browser-conversation-force-refresh"]');
    const conversation = root.locator('.conversation-view');
    await root.locator('.toggle-conversation').click();
    await expect(conversation.locator('.prompt-turn[data-message-id="old-browser-user"]')).toBeVisible();

    await root.locator('.toggle-terminal').click();
    await root.locator('.toggle-conversation').click();
    // A primed surface is resumed as it was: the hot tail comes from the stream-init replay (next test),
    // the durable pages from the conversation-updated push - not from another full page fetch.
    await expect(conversation.locator('.prompt-turn[data-message-id="old-browser-user"]')).toBeVisible();
    await expect(conversation.locator('.prompt-turn[data-message-id="fresh-browser-user"]')).toHaveCount(0);

    expect(messageFetches).toBe(1);
    expect(urls.every((url) => new URL(url).searchParams.get('nocache') === null)).toBe(true);
  });

  test('Conversation toggle replays stream-init tail when HTTP history is behind terminal output', async ({ page }) => {
    await page.route('**/api/session/messages**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page([
            {
              role: 'user',
              text: 'Stale browser conversation prompt',
              parentUuid: 'stale-browser-user',
              timestamp: '2026-05-02T12:00:00Z',
            },
            {
              role: 'assistant',
              text: 'Stale browser conversation reply',
              parentUuid: 'stale-browser-assistant',
              timestamp: '2026-05-02T12:00:01Z',
            },
          ], { status: 'ready' })),
      });
    });

    await page.evaluate(() => {
      const sid = 'browser-conversation-stream-init-tail';
      const area = document.getElementById('terminal-area');
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';

      window._ctmState.sessions.set(sid, {
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sid));

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'Latest from session output window';
      xterm.style.cssText = 'display:block;flex:1;background:#050505;color:#eee;padding:12px;';

      const conv = createConversationView(sid);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conv);
      area.appendChild(container);

    });

    const sid = 'browser-conversation-stream-init-tail';
    const root = page.locator(`.term-container[data-session-id="${sid}"]`);
    const conversation = root.locator('.conversation-view');
    await root.locator('.toggle-conversation').click();

    await page.evaluate((sessionId) => {
      handleStreamMessage({
        type: 'stream-init',
        ctmSessionId: sessionId,
        sessionId,
        events: [
          {
            type: 'assistant',
            data: {
              type: 'assistant',
              text: 'Latest from session output window',
              parentUuid: 'latest-output-window-assistant',
            },
            timestamp: '2026-05-02T12:00:02Z',
          },
        ],
      });
    }, sid);

    const latestTurn = conversation.locator('.prompt-turn[data-message-id="stale-browser-user"]');
    await expect(latestTurn).toBeVisible();
    // The latest turn opens by default (older turns stay collapsed).
    await expect(latestTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(latestTurn).toContainText('Stale browser conversation reply');
    await expect(latestTurn).toContainText('Latest from session output window');
  });

  test('Conversation renders Codex tail-repaired paginated history after a prompt send', async ({ page }) => {
    const urls = [];
    await page.route('**/api/session/messages**', async (route) => {
      urls.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page([
            {
              role: 'user',
              text: 'Older cached Codex prompt',
              parentUuid: 'codex-cache-user',
              timestamp: '2026-05-02T12:00:00Z',
            },
            {
              role: 'assistant',
              text: 'Older cached Codex reply',
              parentUuid: 'codex-cache-assistant',
              timestamp: '2026-05-02T12:00:01Z',
            },
            {
              role: 'user',
              text: 'Fresh prompt just sent through Codex',
              parentUuid: 'codex-tail-user',
              timestamp: '2026-05-02T12:01:00Z',
            },
          ], { status: 'ready' })),
      });
    });

    await page.evaluate(() => {
      const sid = 'browser-conversation-codex-tail-repair';
      const area = document.getElementById('terminal-area');
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';

      window._ctmState.sessions.set(sid, {
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sid));

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'Codex terminal placeholder after prompt send';
      xterm.style.cssText = 'display:block;flex:1;background:#050505;color:#eee;padding:12px;';

      const conv = createConversationView(sid);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conv);
      area.appendChild(container);

    });

    const sid = 'browser-conversation-codex-tail-repair';
    const root = page.locator(`.term-container[data-session-id="${sid}"]`);
    const conversation = root.locator('.conversation-view');
    await root.locator('.toggle-conversation').click();

    await expect(conversation.locator('.prompt-turn[data-message-id="codex-tail-user"]')).toBeVisible();
    await expect(conversation).toContainText('Fresh prompt just sent through Codex');
    await expect(conversation.locator('.conversation-loading')).toHaveCount(0);
    expect(urls).toHaveLength(1);
    const firstUrl = new URL(urls[0]);
    expect(firstUrl.searchParams.get('conversationContract')).toBe('4');
    expect(firstUrl.searchParams.get('limitTurns')).toBe('12');
    expect(firstUrl.searchParams.has('before')).toBe(false);
  });

  test('Conversation opens the latest prompt and tags Running or Latest from live status', async ({ page }) => {
    await page.route('**/api/stream/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sessions: [] }),
      });
    });
    await page.route('**/api/session/messages**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildConversationV4Page([
            {
              role: 'user',
              text: 'Older conversation prompt',
              parentUuid: 'conversation-recency-older-user',
              timestamp: '2026-05-02T12:00:00Z',
            },
            {
              role: 'assistant',
              text: 'Older conversation reply',
              parentUuid: 'conversation-recency-older-assistant',
              timestamp: '2026-05-02T12:00:01Z',
            },
            {
              role: 'user',
              text: 'Latest conversation prompt',
              parentUuid: 'conversation-recency-latest-user',
              timestamp: '2026-05-02T12:01:00Z',
            },
          ], { status: 'ready' })),
      });
    });

    await page.evaluate(() => {
      const sid = 'browser-conversation-recency-status';
      const area = document.getElementById('terminal-area');
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';

      window._ctmState.sessions.set(sid, {
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: { focus() {} },
      });

      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      toolbar.appendChild(createViewToggle(sid));

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'Terminal placeholder';
      xterm.style.cssText = 'display:block;flex:1;background:#050505;color:#eee;padding:12px;';

      const conv = createConversationView(sid);
      container.appendChild(toolbar);
      container.appendChild(xterm);
      container.appendChild(conv);
      area.appendChild(container);

    });

    const sid = 'browser-conversation-recency-status';
    const root = page.locator(`.term-container[data-session-id="${sid}"]`);
    const conversation = root.locator('.conversation-view');
    await root.locator('.toggle-conversation').click();

    const olderTurn = conversation.locator('.prompt-turn[data-message-id="conversation-recency-older-user"]');
    const latestTurn = conversation.locator('.prompt-turn[data-message-id="conversation-recency-latest-user"]');
    await expect(latestTurn).toBeVisible();
    // The latest turn opens by default (older turns stay collapsed).
    await expect(latestTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(latestTurn.locator('.prompt-turn-recency-badge.latest')).toHaveText('Latest');
    await expect(olderTurn.locator('.prompt-turn-recency-badge')).toHaveCount(0);

    await page.evaluate((sessionId) => {
      // The verdict comes from SessionPhase.renderFromRow(s._statusRow), so drive the status
      // row; the stream-status frame only triggers the latest-prompt refresh.
      applyStatusRow(window._ctmState.sessions.get(sessionId), {
        status: 'running', statusReason: 'turn:conversation-recency', verdictAt: Date.now(), statusTimestamp: Date.now(),
      });
      handleStreamMessage({
        type: 'stream-status',
        ctmSessionId: sessionId,
        sessionId,
        status: 'running',
        timestamp: Date.now(),
      });
    }, sid);
    await expect(latestTurn.locator('.prompt-turn-status.running')).toHaveText('Running');

    await page.evaluate((sessionId) => {
      // Live user rows arrive stamped by the server.
      handleStreamMessage({
        type: 'stream-event',
        id: 'conversation-recency-live-user',
        ctmSessionId: sessionId,
        sessionId,
        eventType: 'user',
        data: {
          type: 'user',
          kind: 'user_prompt',
          provenance: 'human',
          text: 'Live newest conversation prompt',
          parentUuid: 'conversation-recency-live-user',
        },
        timestamp: '2026-05-02T12:02:00Z',
      });
    }, sid);

    const liveTurn = conversation.locator('.prompt-turn[data-message-id="conversation-recency-live-user"]');
    await expect(liveTurn).toBeVisible();
    // The live-appended turn is now the latest, so it opens by default too.
    await expect(liveTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(liveTurn.locator('.prompt-turn-status.running')).toHaveText('Running');
    await expect(latestTurn.locator('.prompt-turn-recency-badge')).toHaveCount(0);

    await page.evaluate((sessionId) => {
      // The verdict comes from SessionPhase.renderFromRow(s._statusRow), so drive the status
      // row; the stream-status frame only triggers the latest-prompt refresh.
      applyStatusRow(window._ctmState.sessions.get(sessionId), {
        status: 'idle', statusReason: 'turn:conversation-recency', verdictAt: Date.now(), statusTimestamp: Date.now(),
      });
      handleStreamMessage({
        type: 'stream-status',
        ctmSessionId: sessionId,
        sessionId,
        status: 'idle',
        timestamp: Date.now(),
      });
    }, sid);
    await expect(liveTurn.locator('.prompt-turn-recency-badge.latest')).toHaveText('Latest');
  });
});

test.describe('Conversation async hydration ownership', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
  });

  for (const kind of ['entries', 'overflow']) {
    for (const replaceTarget of [false, true]) {
      test(`${kind} held response ${replaceTarget ? 'cannot hydrate a replaced same-key turn' : 'still hydrates its unchanged turn'}`, async ({ page }) => {
        const sid = `browser-hydration-${kind}-${replaceTarget ? 'replaced' : 'current'}`;
        const initial = buildConversationV4Page([
          { role: 'user', id: 'hydration-prompt', text: 'Hydration ownership prompt' },
          { role: 'assistant', id: 'hydration-answer', text: 'Original bounded preview' },
        ]);
        const turn = initial.turns[0];
        if (kind === 'entries') {
          turn.elided = { count: 1, bytes: 60, entriesCursor: 'held-hydration-entries' };
        }
        const replacement = JSON.parse(JSON.stringify(initial));
        replacement.turns[0].entries[0].text = 'Replacement bounded preview';
        replacement.turns[0].rowCount += 1;
        replacement.turns[0].byteCount += 100;
        replacement.turns[0].endedAtMs += 1;

        let release;
        let markStarted;
        const held = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { markStarted = resolve; });
        let hydrationRequests = 0;
        await page.route('**/api/session/messages**', async route => {
          const entries = new URL(route.request().url()).searchParams.get('entries');
          if (entries != null) {
            hydrationRequests += 1;
            markStarted();
            await held;
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
              contractVersion: 4, turnId: turn.turnId,
              entries: [{ kind: 'answer', stableKeys: ['hydration-earlier'], text: 'OLD fetched earlier entry',
                createdAtMs: turn.entries[0].createdAtMs - 1, final: false, hiddenReasoningCount: 0 }],
            }) });
          } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(initial) });
          }
        });
        await page.route('**/api/session/message-content?**', async route => {
          hydrationRequests += 1;
          markStarted();
          await held;
          await route.fulfill({ status: 200, contentType: 'application/json',
            body: JSON.stringify({ message: { role: 'assistant', text: 'OLD fetched full body' } }) });
        });

        try {
          await page.evaluate(sessionId => {
            const root = document.createElement('div');
            root.className = 'term-container active';
            root.dataset.sessionId = sessionId;
            root.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';
            window._ctmState.sessions.set(sessionId, { id: sessionId, container: root,
              meta: { cmd: 'codex' }, term: { focus() {} } });
            const toolbar = document.createElement('div');
            toolbar.className = 'session-toolbar';
            toolbar.appendChild(createViewToggle(sessionId));
            const terminal = document.createElement('div');
            terminal.className = 'xterm';
            const conv = createConversationView(sessionId);
            root.append(toolbar, terminal, conv);
            document.getElementById('terminal-area').appendChild(root);
          }, sid);
          const root = page.locator(`.term-container[data-session-id="${sid}"]`);
          const view = root.locator('.conversation-view');
          await root.locator('.toggle-conversation').click();
          await expect(view).toContainText('Original bounded preview');
          // The latest (only) turn opens by default, so the elided/overflow loader
          // inside its response is already reachable. Clicking the header here would instead RECORD an
          // owner "closed" choice and hide the loader (app.css: .prompt-turn-response {
          // display: none } until .expanded) — not this case's subject.
          await expect(view.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
          await page.evaluate(sessionId => {
            const view = document.querySelector(`.conversation-view[data-session-id="${sessionId}"]`);
            const controller = _conversationController(sessionId, view);
            window.__hydrationOwnerBefore = { controller, turn: controller.store.turnWindow()[0] };
          }, sid);
          if (kind === 'overflow') {
            // The generic event renderer is the existing overflow-loader integration. The
            // v4 entry-to-record projection currently drops contentOverflow; do not pretend
            // this synthetic v4 page qualifies that separate propagation boundary.
            await page.evaluate(sessionId => {
              const view = document.querySelector(`.conversation-view[data-session-id="${sessionId}"]`);
              view.appendChild(renderConversationEvent({ type: 'assistant', id: 'hydration-answer', sessionId,
                data: { text: 'Original bounded preview',
                  contentOverflow: { sessionId, messageIndex: 42, originalBytes: 500000 } } }));
            }, sid);
          }
          const responseDone = page.waitForResponse(response => {
            const url = new URL(response.url());
            return kind === 'entries' ? url.searchParams.has('entries') : url.pathname === '/api/session/message-content';
          });
          await view.locator(kind === 'entries' ? '.conversation-elided-row' : '.conversation-overflow-load').click();
          await started;
          expect(hydrationRequests).toBe(1);

          if (replaceTarget) {
            const replaced = await page.evaluate(async ({ sessionId, body }) => {
              const view = document.querySelector(`.conversation-view[data-session-id="${sessionId}"]`);
              const controller = _conversationController(sessionId, view);
              const before = window.__hydrationOwnerBefore;
              const result = controller.deliverPage(body, { requestContext: { direction: 'prime' } });
              if (result.renderWindow) await controller.waitForProjection(result.renderWindow.revision);
              return { sameController: controller === before.controller,
                changedTurn: controller.store.turnById(body.turns[0].turnId) !== before.turn,
                accepted: result.accepted };
            }, { sessionId: sid, body: replacement });
            expect(replaced).toEqual({ sameController: true, changedTurn: true, accepted: true });
            await expect(view).toContainText('Replacement bounded preview');
          }
          release();
          const response = await responseDone;
          await response.finished();
          // Drain the browser's response-consumption/microtask and rendering phases, not a
          // wall-clock performance budget. Positive cases also require actual store publication.
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          if (!replaceTarget) {
            await expect(view).toContainText(kind === 'entries' ? 'OLD fetched earlier entry' : 'OLD fetched full body');
          }
          const stored = await page.evaluate(sessionId => {
            const controller = window.__hydrationOwnerBefore.controller;
            const target = controller.store.turnWindow()[0];
            return { text: target.entries.map(entry => entry.text).join('\n'), elided: !!target.elided,
              controllerRetained: controller === _conversationController(sessionId,
                document.querySelector(`.conversation-view[data-session-id="${sessionId}"]`)) };
          }, sid);
          expect(stored.controllerRetained).toBe(true);
          if (replaceTarget) {
            expect(stored.text).toBe('Replacement bounded preview');
            expect(stored.elided).toBe(kind === 'entries');
            await expect(view).not.toContainText('OLD fetched');
          } else if (kind === 'entries') {
            expect(stored.text).toContain('OLD fetched earlier entry');
            expect(stored.elided).toBe(false);
          } else {
            expect(stored.text).toBe('OLD fetched full body');
          }
        } finally {
          release();
        }
      });
    }
  }
});

test.describe('Conversation overflow publication failures', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
  });

  for (const disposition of ['retry-current', 'replace-before-retry']) {
    test(`own overflow render failure preserves retry ownership: ${disposition}`, async ({ page }) => {
      const sid = `browser-overflow-render-${disposition}`;
      let requests = 0;
      await page.route('**/api/session/message-content?**', async route => {
        requests += 1;
        await route.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ message: { role: 'assistant', text: `Hydrated body ${requests}` } }) });
      });
      await page.evaluate(sessionId => {
        const root = document.createElement('div');
        root.className = 'term-container active';
        root.dataset.sessionId = sessionId;
        root.style.cssText = 'display:flex;width:960px;height:520px;position:relative;';
        const view = createConversationView(sessionId);
        view.style.display = 'flex';
        root.appendChild(view);
        document.getElementById('terminal-area').appendChild(root);
        window._ctmState.sessions.set(sessionId, { id: sessionId, container: root, meta: { cmd: 'codex' } });
        _streamState.activeView.set(sessionId, 'conversation');
        const state = { throwRender: true, throws: 0 };
        const controller = _streamState._conversationControllers.getOrCreate(sessionId, 41015, {
          render(window, context) {
            if (context.reason === 'overflow-hydration' && state.throwRender) {
              state.throws += 1;
              throw new Error('Owned overflow projection failed');
            }
            return { committed: true, revision: window.revision };
          },
        });
        controller.activate({});
        const turn = { turnId: 'render-failure-turn', ordinal: 0, kind: 'human',
          firstPositionKey: '00001|a', cursor: '00001|a|render-failure-turn|2',
          startedAtMs: 1, endedAtMs: 2, rowCount: 2, byteCount: 30,
          prompt: { stableKey: 'render-failure-prompt', text: 'prompt', createdAtMs: 1, provenance: 'human' },
          entries: [{ kind: 'answer', stableKeys: ['render-failure-answer'], text: 'Bounded preview',
            createdAtMs: 2, final: true, hiddenReasoningCount: 0 }] };
        const body = { contractVersion: 4, status: 'ready', generation: '2', turns: [turn],
          turnCount: 1, hasOlder: false, hasNewer: false };
        controller.deliverPage(body);
        view.appendChild(renderConversationEvent({ type: 'assistant', id: 'render-failure-answer', sessionId,
          data: { text: 'Bounded preview', contentOverflow: { sessionId, messageIndex: 42, originalBytes: 500000 } } }));
        window.__overflowPublicationFixture = { controller, state, body };
      }, sid);

      const button = page.locator(`.conversation-view[data-session-id="${sid}"] .conversation-overflow-load`);
      await button.click();
      await expect.poll(() => page.evaluate(() => {
        const { controller, state } = window.__overflowPublicationFixture;
        return { text: controller.store.turnById('render-failure-turn').entries[0].text, throws: state.throws };
      })).toEqual({ text: 'Hydrated body 1', throws: 1 });
      await expect(button).toHaveText('Retry full content');
      await expect(button).toBeEnabled();
      await expect(button).toHaveAttribute('title', 'Owned overflow projection failed');
      expect(requests).toBe(1);

      if (disposition === 'retry-current') {
        await page.evaluate(() => { window.__overflowPublicationFixture.state.throwRender = false; });
        await button.click();
        await expect.poll(() => page.evaluate(() => window.__overflowPublicationFixture.controller.store
          .turnById('render-failure-turn').entries[0].text)).toBe('Hydrated body 2');
        expect(requests).toBe(2);
      } else {
        const replacement = await page.evaluate(() => {
          const { controller, body } = window.__overflowPublicationFixture;
          const old = controller.store.turnById('render-failure-turn');
          const next = structuredClone(body);
          next.turns[0].entries[0].text = 'Foreign replacement text';
          next.turns[0].rowCount += 1;
          next.turns[0].byteCount += 100;
          controller.deliverPage(next);
          return controller.store.turnById('render-failure-turn') !== old;
        });
        expect(replacement).toBe(true);
        await button.click();
        expect(requests).toBe(1);
        expect(await page.evaluate(() => window.__overflowPublicationFixture.controller.store
          .turnById('render-failure-turn').entries[0].text)).toBe('Foreign replacement text');
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Namespace observation carriers, real-Chromium half. Two independent cases,
// appended to the existing reprime owner and reusing openCTM/installRenderIsolation:
// no new file, no fixture edit, and no fake global injection — both read what the
// REAL /index.html script graph produced.
// ---------------------------------------------------------------------------

test('the served page graph loads codec, carrier and contract in dependency order and normalizes namespace metadata', async ({ page }) => {
  await openCTM(page);
  const result = await page.evaluate(() => {
    const scripts = Array.from(document.querySelectorAll('script[src]'))
      .map((script) => String(script.getAttribute('src') || '').split('?')[0].replace(/^\//, ''));
    const position = (path) => scripts.indexOf(path);
    const occurrences = (path) => scripts.filter((src) => src === path).length;
    const proof = (overrides = {}) => ({
      version: 1,
      serverBootId: '5e557795-5e55-1063-841b-da6060024cbf',
      storeEpoch: '0123456789abcdef0123456789abcdef',
      canonicalSessionId: 'session\u0000identity',
      view: 'conversation-v4',
      population: 'materialized',
      historyLifetimeId: 'fedcba9876543210fedcba9876543210',
      orderingRevision: '9007199254740993',
      ...overrides,
    });
    const body = () => ({
      contractVersion: 4,
      status: 'ready',
      generation: '9',
      turns: [{ turnId: 'browser-carrier-turn', ordinal: 0, kind: 'human', entries: [] }],
      hasOlder: true,
      olderCursor: '000009|browser-carrier-turn|2',
      hasNewer: false,
      turnCount: 4,
      rowHwm: { maxRowId: 41, maxMessageIndex: 9, rowCount: 12, projectionEpoch: 3 },
      historyViewProof: proof(),
      resumeHistoryViewProof: proof({
        storeEpoch: 'fedcba9876543210fedcba9876543210',
        historyLifetimeId: '0123456789abcdef0123456789abcdef',
        orderingRevision: '9007199254740992',
      }),
    });
    const contract = window.CTMConversationPageContract;
    const qualifiedBody = body();
    const page1 = contract.normalizeConversationPage(qualifiedBody);
    const captured = {
      served: { ...page1.historyViewProof },
      resume: { ...page1.resumeHistoryViewProof },
    };
    const frozen = {
      served: Object.isFrozen(page1.historyViewProof),
      resume: Object.isFrozen(page1.resumeHistoryViewProof),
      page: Object.isFrozen(page1),
    };
    const copies = {
      served: page1.historyViewProof !== qualifiedBody.historyViewProof,
      resume: page1.resumeHistoryViewProof !== qualifiedBody.resumeHistoryViewProof,
      distinct: page1.historyViewProof !== page1.resumeHistoryViewProof,
    };
    qualifiedBody.historyViewProof.view = 'conversation-v2';
    qualifiedBody.historyViewProof.orderingRevision = '2';
    qualifiedBody.historyViewProof.canonicalSessionId = 'mutated-after-capture';
    qualifiedBody.resumeHistoryViewProof.historyLifetimeId = 'ffffffffffffffffffffffffffffffff';
    const afterMutation = {
      served: { ...page1.historyViewProof },
      resume: { ...page1.resumeHistoryViewProof },
    };
    const content = {
      status: page1.status,
      turnCount: page1.turnCount,
      turns: page1.turns.length,
      hasOlder: page1.hasOlder,
      olderCursor: page1.olderCursor,
      maxRowId: page1.rowHwm && page1.rowHwm.maxRowId,
      projectionEpoch: page1.rowHwm && page1.rowHwm.projectionEpoch,
      authoritative: page1.coverage && page1.coverage.authoritative,
    };
    // Same invocation, same content, but each pair carries the OTHER view: the
    // served pair declines to its own null marker while the resume pair
    // qualifies, proving the pairs are independent and the view is not relabeled.
    const crossViewBody = body();
    crossViewBody.historyViewProof = proof({ view: 'conversation-v2' });
    crossViewBody.resumeHistoryViewProof = proof({ view: 'conversation-v4' });
    const page2 = contract.normalizeConversationPage(crossViewBody);
    const crossView = {
      served: page2.historyViewProof,
      servedError: 'historyViewProofError' in page2,
      resume: { ...page2.resumeHistoryViewProof },
      status: page2.status,
      turnCount: page2.turnCount,
      olderCursor: page2.olderCursor,
    };
    // Own null + the exact literal marker on the served side, and a qualified target copy that
    // drops its own marker: this browser case proves served-marker retention and target-marker
    // omission. Positive target-marker retention is covered by the real Node/VM cases.
    const markerBody = body();
    markerBody.historyViewProof = proof({ view: 'conversation-v2' });
    markerBody.historyViewProofError = 'namespace_read_failed';
    markerBody.resumeHistoryViewProof = proof({ view: 'conversation-v4' });
    markerBody.resumeHistoryViewProofError = 'namespace_read_failed';
    const page3 = contract.normalizeConversationPage(markerBody);
    const marker = {
      served: page3.historyViewProof,
      servedMarker: page3.historyViewProofError,
      servedMarkerOwn: Object.prototype.hasOwnProperty.call(page3, 'historyViewProofError'),
      resume: { ...page3.resumeHistoryViewProof },
      resumeMarkerOwn: Object.prototype.hasOwnProperty.call(page3, 'resumeHistoryViewProofError'),
      status: page3.status,
      turnCount: page3.turnCount,
      olderCursor: page3.olderCursor,
    };
    return {
      globals: {
        codec: typeof window.CTMHistoryViewProof?.normalizeHistoryViewProof,
        carrier: typeof window.CTMHistoryViewObservation?.historyViewObservationFields,
        contract: typeof window.CTMConversationPageContract?.normalizeConversationPage,
      },
      order: {
        codec: position('js/history-view-proof.js'),
        carrier: position('js/history-view-observation-fields.js'),
        registry: position('js/memda-history-request-registry.js'),
        memda: position('js/memda-session.js'),
        contract: position('js/conversation-page-contract.js'),
        codecOccurrences: occurrences('js/history-view-proof.js'),
        carrierOccurrences: occurrences('js/history-view-observation-fields.js'),
      },
      captured,
      frozen,
      copies,
      afterMutation,
      content,
      crossView,
      marker,
    };
  });

  expect(result.globals).toEqual({ codec: 'function', carrier: 'function', contract: 'function' });
  expect(result.order.codecOccurrences).toBe(1);
  expect(result.order.carrierOccurrences).toBe(1);
  expect(result.order.codec).toBeGreaterThanOrEqual(0);
  expect(result.order.carrier).toBeGreaterThanOrEqual(0);
  expect(result.order.codec).toBeLessThan(result.order.carrier);
  expect(result.order.carrier).toBeLessThan(result.order.registry);
  expect(result.order.registry).toBeLessThan(result.order.memda);
  expect(result.order.registry).toBeLessThan(result.order.contract);

  const servedBytes = {
    version: 1,
    serverBootId: '5e557795-5e55-1063-841b-da6060024cbf',
    storeEpoch: '0123456789abcdef0123456789abcdef',
    canonicalSessionId: 'session\u0000identity',
    view: 'conversation-v4',
    population: 'materialized',
    historyLifetimeId: 'fedcba9876543210fedcba9876543210',
    orderingRevision: '9007199254740993',
  };
  const resumeBytes = {
    ...servedBytes,
    storeEpoch: 'fedcba9876543210fedcba9876543210',
    historyLifetimeId: '0123456789abcdef0123456789abcdef',
    orderingRevision: '9007199254740992',
  };
  expect(result.captured.served).toEqual(servedBytes);
  expect(result.captured.resume).toEqual(resumeBytes);
  expect(result.frozen).toEqual({ served: true, resume: true, page: false });
  expect(result.copies).toEqual({ served: true, resume: true, distinct: true });
  expect(result.afterMutation.served).toEqual(servedBytes);
  expect(result.afterMutation.resume).toEqual(resumeBytes);
  expect(result.content).toEqual({
    status: 'ready',
    turnCount: 4,
    turns: 1,
    hasOlder: true,
    olderCursor: '000009|browser-carrier-turn|2',
    maxRowId: 41,
    projectionEpoch: 3,
    authoritative: true,
  });
  expect(result.crossView.served).toBeNull();
  expect(result.crossView.servedError).toBe(false);
  expect(result.crossView.resume).toEqual(servedBytes);
  expect(result.crossView.status).toBe('ready');
  expect(result.crossView.turnCount).toBe(4);
  expect(result.crossView.olderCursor).toBe('000009|browser-carrier-turn|2');
  expect(result.marker.served).toBeNull();
  expect(result.marker.servedMarker).toBe('namespace_read_failed');
  expect(result.marker.servedMarkerOwn).toBe(true);
  expect(result.marker.resume).toEqual(servedBytes);
  expect(result.marker.resumeMarkerOwn).toBe(false);
  expect(result.marker.status).toBe('ready');
  expect(result.marker.turnCount).toBe(4);
  expect(result.marker.olderCursor).toBe('000009|browser-carrier-turn|2');
});

test('the loaded application leaves no orphan draftTouched global and still initializes its session API', async ({ page }) => {
  await openCTM(page);
  const result = await page.evaluate(() => ({
    // No test-side delete/stub/iframe hiding: this reads the property the real
    // script evaluation produced. The picker's same-spelled `draftTouched` is a
    // local binding inside openMemdaModelPicker, so this oracle says nothing
    // about picker behaviour and claims no public-release regression.
    draftTouched: Object.getOwnPropertyDescriptor(window, 'draftTouched'),
    requestHistory: typeof window.MemdaSession?.requestHistory,
    sessionsAttached: !!window._ctmState?.sessions,
  }));
  expect(result.draftTouched).toBeUndefined();
  expect(result.requestHistory).toBe('function');
  expect(result.sessionsAttached).toBe(true);
});
