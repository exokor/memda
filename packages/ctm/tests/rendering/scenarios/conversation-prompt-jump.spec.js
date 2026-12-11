'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Conversation prompt jump', () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openCTM(page);
  });

  test('tracks the prompt that owns the visible response and returns to its header', async ({ page }) => {
    await page.evaluate(() => {
      const sid = 'conversation-prompt-jump';
      const host = document.createElement('div');
      host.id = 'conversation-prompt-jump-host';
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = [
        'position:absolute',
        'inset:18px 24px',
        'z-index:100',
        'display:flex',
        'width:auto',
        'height:auto',
      ].join(';');

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.width = '100%';
      convView.style.height = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);
      _streamState.activeView.set(sid, 'conversation');

      const prompts = [
        'Audit the incremental importer before changing its cursor contract.',
        'Compare the provider adapters and preserve their ordering guarantees.',
        'Run the complete regression matrix and report the evidence.',
        'Review the rollout guardrails before integrating the branch.',
        'Summarize the final verification without dropping known limitations.',
      ];
      const events = [];
      prompts.forEach((prompt, turnIndex) => {
        events.push({
          type: 'user',
          data: { text: prompt, parentUuid: `prompt-jump-user-${turnIndex}` },
          timestamp: `2026-07-23T10:0${turnIndex}:00Z`,
        });
        events.push({
          type: 'assistant',
          data: {
            text: Array.from({ length: 38 }, (_, lineIndex) => (
              `Response ${turnIndex + 1}, detail ${lineIndex + 1}: `
              + 'This deliberately long paragraph keeps the owning prompt outside the viewport.'
            )).join('\n\n'),
            parentUuid: `prompt-jump-assistant-${turnIndex}`,
          },
          timestamp: `2026-07-23T10:0${turnIndex}:01Z`,
        });
      });
      populateConversationView(convView, events);
      convView.querySelectorAll('.prompt-turn').forEach((turn) => MR.setPromptTurnExpanded(turn, true));
      convView.scrollTop = convView.scrollHeight;
      convView.dispatchEvent(new Event('scroll'));
    });

    const host = page.locator('#conversation-prompt-jump-host');
    const convView = host.locator('.conversation-view');
    const jump = host.locator('.conversation-prompt-jump');
    const readResponseOf = (turnIndex, offset) => convView.evaluate(async (view, [index, extra]) => {
      const turn = view.querySelectorAll('.prompt-turn')[index];
      const header = turn.querySelector('.prompt-turn-header');
      turn.scrollIntoView({ block: 'start' });
      view.scrollTop += header.getBoundingClientRect().height + extra;
      view.dispatchEvent(new Event('scroll'));
      // Cards use content-visibility:auto: hit-testing at the reading edge is reliable only once the
      // scrolled-to card has painted, so signal the scroll again after two frames.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      view.dispatchEvent(new Event('scroll'));
    }, [turnIndex, offset]);
    await expect(jump).toBeHidden();
    expect(await convView.evaluate((view) => !!view._promptJumpResizeObserver)).toBe(false);

    await readResponseOf(0, 240);

    await expect(jump).toBeVisible();
    await expect(jump).toContainText('Prompt');
    await expect(jump.locator('.conversation-prompt-jump-preview')).toContainText('Audit the incremental importer');
    expect(await convView.evaluate((view) => !!view._promptJumpResizeObserver)).toBe(true);

    const firstGeometry = await page.evaluate(() => {
      const hostEl = document.getElementById('conversation-prompt-jump-host');
      const view = hostEl.querySelector('.conversation-view');
      const button = hostEl.querySelector('.conversation-prompt-jump');
      const viewRect = view.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      return {
        topInset: buttonRect.top - viewRect.top,
        rightInset: viewRect.right - buttonRect.right,
        insideHorizontally: buttonRect.left >= viewRect.left && buttonRect.right <= viewRect.right,
        noHorizontalOverflow: view.scrollWidth <= view.clientWidth + 1,
      };
    });
    expect(firstGeometry.topInset).toBeGreaterThanOrEqual(8);
    expect(firstGeometry.topInset).toBeLessThanOrEqual(24);
    expect(firstGeometry.rightInset).toBeGreaterThanOrEqual(12);
    expect(firstGeometry.insideHorizontally).toBe(true);
    expect(firstGeometry.noHorizontalOverflow).toBe(true);

    await host.evaluate((element) => {
      element.style.inset = '36px 780px 36px 80px';
    });
    // A width change reflows the cards and moves what sits at the reading edge; re-establish "reading turn 0's response" so the compact geometry is asserted on a legitimately shown chip.
    await readResponseOf(0, 240);
    await expect.poll(async () => page.evaluate(() => {
      const hostEl = document.getElementById('conversation-prompt-jump-host');
      const viewRect = hostEl.querySelector('.conversation-view').getBoundingClientRect();
      const buttonRect = hostEl.querySelector('.conversation-prompt-jump').getBoundingClientRect();
      return buttonRect.left >= viewRect.left
        && buttonRect.right <= viewRect.right
        && buttonRect.top >= viewRect.top + 8;
    })).toBe(true);
    await expect(host.locator('.conversation-prompt-jump-layer')).toHaveClass(/compact/);
    await expect(jump.locator('.conversation-prompt-jump-preview')).toBeHidden();
    await host.evaluate((element) => {
      element.style.inset = '18px 24px';
    });
    await readResponseOf(0, 240);
    await expect(jump).toBeVisible();
    await expect(host.locator('.conversation-prompt-jump-layer')).not.toHaveClass(/compact/);

    await readResponseOf(1, 260);

    await expect(jump.locator('.conversation-prompt-jump-preview')).toContainText('Compare the provider adapters');
    await jump.click();

    await expect.poll(async () => page.evaluate(() => {
      const hostEl = document.getElementById('conversation-prompt-jump-host');
      const view = hostEl.querySelector('.conversation-view');
      const header = view.querySelectorAll('.prompt-turn')[1].querySelector('.prompt-turn-header');
      const viewRect = view.getBoundingClientRect();
      const headerRect = header.getBoundingClientRect();
      return {
        topInset: headerRect.top - viewRect.top,
        focused: document.activeElement === header,
      };
    })).toEqual({
      topInset: expect.any(Number),
      focused: true,
    });

    const aligned = await page.evaluate(() => {
      const hostEl = document.getElementById('conversation-prompt-jump-host');
      const view = hostEl.querySelector('.conversation-view');
      const header = view.querySelectorAll('.prompt-turn')[1].querySelector('.prompt-turn-header');
      return header.getBoundingClientRect().top - view.getBoundingClientRect().top;
    });
    expect(aligned).toBeGreaterThanOrEqual(8);
    expect(aligned).toBeLessThanOrEqual(20);
    await expect(jump).toBeHidden();
    expect(await convView.evaluate((view) => !!view._promptJumpResizeObserver)).toBe(false);

    await convView.evaluate((view) => {
      view.scrollTop = view.scrollHeight;
      view.dispatchEvent(new Event('scroll'));
    });
    await expect(jump).toBeHidden();
  });
});
