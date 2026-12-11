// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Conversation search', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('Cmd/Ctrl+F searches the active conversation view instead of hidden terminal buffer', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'conversation-search-session';
      const terminalCalls = [];
      const container = document.createElement('div');
      container.className = 'term-container active';
      container.dataset.sessionId = sid;
      container.style.cssText = 'position:relative;display:flex;height:600px;width:900px;';

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.style.display = 'none';
      container.appendChild(xterm);

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      container.appendChild(convView);
      document.getElementById('terminal-area').appendChild(container);

      populateConversationView(convView, [
        { type: 'user', data: { text: 'Please inspect the conversation needle path.' }, timestamp: '2026-05-01T10:00:00Z' },
        { type: 'assistant', data: { text: 'I found one needle in the active conversation view.' }, timestamp: '2026-05-01T10:00:01Z' },
      ]);

      const session = {
        _id: sid,
        id: sid,
        container,
        meta: { cmd: 'codex' },
        term: {
          hasSelection: () => false,
          getSelection: () => '',
        },
        searchAddon: {
          findNext: (...args) => terminalCalls.push(['next', ...args]),
          findPrevious: (...args) => terminalCalls.push(['prev', ...args]),
          clearDecorations: () => terminalCalls.push(['clear']),
        },
      };
      window._ctmState.sessions.set(sid, session);
      window._ctmState.activeTab = sid;

      try {
        openTermSearch();
        const input = container.querySelector('.term-search-bar input');
        input.value = 'needle';
        input.dispatchEvent(new Event('input', { bubbles: true }));

        const marks = Array.from(convView.querySelectorAll('.review-search-highlight'));
        const current = convView.querySelector('.review-search-highlight.current');
        const count = container.querySelector('.term-search-bar .search-count')?.textContent || '';

        container.querySelector('.term-search-bar .search-next').click();
        const afterNext = container.querySelector('.term-search-bar .search-count')?.textContent || '';

        return {
          mode: container.querySelector('.term-search-bar')?.dataset.searchMode,
          count,
          afterNext,
          markedTexts: marks.map(el => el.textContent),
          currentText: current && current.textContent,
          terminalCalls,
        };
      } finally {
        window._ctmState.sessions.delete(sid);
        container.remove();
      }
    });

    expect(result.mode).toBe('conversation');
    expect(result.count).toBe('1 / 2');
    expect(result.afterNext).toBe('2 / 2');
    expect(result.markedTexts).toEqual(['needle', 'needle']);
    expect(result.currentText).toBe('needle');
    expect(result.terminalCalls).toEqual([]);
  });
});
