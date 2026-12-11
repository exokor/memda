'use strict';

// Structured-capture meta cards in the Conversation tab. Tool activity is never
// a conversation row (user ruling): a tool_call / tool_result event
// renders NOTHING — no card, no fold, no activity group — in bulk populate AND
// live append. Thinking / divider / unknown rows still render, and a legacy
// text-only stream keeps the pre-capture DOM for its prose rows.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function buildHostAndView(page, sid) {
  return page.evaluate((sessionId) => {
    const host = document.createElement('div');
    host.className = 'term-container active';
    host.dataset.sessionId = sessionId;
    host.id = 'meta-cards-host-' + sessionId;
    host.style.cssText = 'width:1100px;height:420px;position:relative;';
    const convView = createConversationView(sessionId);
    convView.style.display = 'flex';
    convView.style.height = '420px';
    convView.style.width = '100%';
    host.appendChild(convView);
    document.getElementById('terminal-area').appendChild(host);
    window.__metaCardsView = convView;
    window.__metaCardsHost = host;
  }, sid);
}

test.describe('Conversation meta cards', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test.afterEach(async ({ page }) => {
    await page.evaluate(() => {
      if (window.__metaCardsHost) { window.__metaCardsHost.remove(); window.__metaCardsHost = null; window.__metaCardsView = null; }
    });
  });

  test('bulk populate: tool call + result render nothing; unknown and the reply still render', async ({ page }) => {
    await buildHostAndView(page, 'meta-cards-populate');
    const result = await page.evaluate(() => {
      const convView = window.__metaCardsView;
      const events = [
        { type: 'user', data: { text: 'Run the tests please', parentUuid: 'u1' }, timestamp: '2026-06-10T10:00:00Z' },
        {
          type: 'summary',
          data: { type: 'system', text: '[Tool: Bash]', metadata: { v: 1, kind: 'tool_call', provider: 'claude', tool: 'Bash', callId: 'toolu_1', argsPreview: '{"command":"npm test"}' } },
          timestamp: '2026-06-10T10:00:01Z',
        },
        {
          type: 'summary',
          data: { type: 'system', text: '[Tool result]\nall 12 tests passed', metadata: { v: 1, kind: 'tool_result', provider: 'claude', callId: 'toolu_1', exitCode: 0, durationMs: 1500 } },
          timestamp: '2026-06-10T10:00:05Z',
        },
        {
          type: 'summary',
          data: { type: 'system', text: '[Unrecorded event: image_generation_call]', metadata: { v: 1, kind: 'unknown', kindHint: 'image_generation_call', raw: '{"type":"image_generation_call"}' } },
          timestamp: '2026-06-10T10:00:06Z',
        },
        { type: 'assistant', data: { text: 'All green.', parentUuid: 'a1' }, timestamp: '2026-06-10T10:00:07Z' },
      ];
      populateConversationView(convView, events);
      return {
        cardCount: convView.querySelectorAll('.tool-card').length,
        groupCount: convView.querySelectorAll('.conv-tool-card-group, .conv-tool-group').length,
        toolTokenText: /\[Tool|all 12 tests passed/.test(convView.textContent),
        unknownCount: convView.querySelectorAll('.unknown-kind').length,
        assistantText: (convView.querySelector('.review-msg.assistant .msg-text') || {}).textContent || '',
      };
    });

    expect(result.cardCount).toBe(0);
    expect(result.groupCount).toBe(0);
    expect(result.toolTokenText).toBe(false);
    expect(result.unknownCount).toBe(1);
    expect(result.assistantText).toContain('All green.');
  });

  // Each reasoning row renders its own standalone "Thinking" card. With
  // tool rows gone entirely, nothing sits between them but the final answer.
  test('reasoning rows stand alone; the tool calls between them render nothing (codex turn)', async ({ page }) => {
    await buildHostAndView(page, 'meta-cards-fold-thinking');
    const result = await page.evaluate(() => {
      const convView = window.__metaCardsView;
      const reasoning = (t, ts) => ({ type: 'summary', data: { type: 'system', text: '[Reasoning]\n' + t, metadata: { v: 1, kind: 'reasoning', provider: 'codex' } }, timestamp: ts });
      const toolCall = (tool, id, ts) => ({ type: 'summary', data: { type: 'system', text: '[Tool: ' + tool + ']', metadata: { v: 1, kind: 'tool_call', provider: 'codex', tool, callId: id, argsPreview: '{}' } }, timestamp: ts });
      const events = [
        { type: 'user', data: { text: 'Do the thing', parentUuid: 'u1' }, timestamp: '2026-06-10T10:00:00Z' },
        reasoning('plan it out', '2026-06-10T10:00:01Z'),
        toolCall('Bash', 'c1', '2026-06-10T10:00:02Z'),
        reasoning('look closer', '2026-06-10T10:00:03Z'),
        toolCall('Edit', 'c2', '2026-06-10T10:00:04Z'),
        reasoning('done', '2026-06-10T10:00:05Z'),
        { type: 'assistant', data: { text: 'Done — the implementation is complete and the suite is fully green; here is a deliberately long substantive final answer so it is treated as a real reply and renders on its own, outside any collapsed operational group.', parentUuid: 'a1' }, timestamp: '2026-06-10T10:00:06Z' },
      ];
      populateConversationView(convView, events);
      return {
        toolCards: convView.querySelectorAll('.tool-card').length,
        groupCount: convView.querySelectorAll('.conv-tool-card-group, .conv-tool-group').length,
        assistantPresent: !!convView.querySelector('.review-msg.assistant'),
        looseThinkingSiblings: convView.querySelectorAll('.thinking-block').length,
      };
    });

    expect(result.toolCards).toBe(0);
    expect(result.groupCount).toBe(0);
    expect(result.assistantPresent).toBe(true);
    expect(result.looseThinkingSiblings).toBe(3); // all three reasoning rows render as standalone Thinking cards
  });

  test('live append: a tool_call, its result, and a replayed call all render nothing', async ({ page }) => {
    await buildHostAndView(page, 'meta-cards-live');
    const result = await page.evaluate(() => {
      const convView = window.__metaCardsView;
      populateConversationView(convView, [
        { type: 'user', data: { text: 'Edit the file', parentUuid: 'u1' }, timestamp: '2026-06-10T11:00:00Z' },
      ]);
      const callEvt = {
        type: 'summary',
        data: { type: 'system', text: '[Tool: Edit]', metadata: { v: 1, kind: 'tool_call', provider: 'claude', tool: 'Edit', callId: 'toolu_9', argsPreview: '{"file_path":"/a.js"}' } },
        timestamp: '2026-06-10T11:00:01Z',
      };
      const sid = convView.dataset.sessionId || 'meta-cards-live';
      // The Conv tab's live path is _applyStreamEvent -> the timeline store; a tool event is not a
      // conversation row and must reach neither the store nor the DOM.
      const deliveries = [
        _applyStreamEvent(sid, convView, callEvt),
        _applyStreamEvent(sid, convView, {
          type: 'summary',
          data: { type: 'system', text: '[Tool result]\nedited ok', metadata: { v: 1, kind: 'tool_result', provider: 'claude', callId: 'toolu_9', durationMs: 320 } },
          timestamp: '2026-06-10T11:00:02Z',
        }),
        _applyStreamEvent(sid, convView, callEvt),
      ];
      return {
        appendedNodes: deliveries.filter(Boolean).length,
        cardCount: convView.querySelectorAll('.tool-card').length,
        toolText: /\[Tool|edited ok/.test(convView.textContent),
        promptTurns: convView.querySelectorAll('.prompt-turn').length,
      };
    });

    expect(result.appendedNodes).toBe(0);
    expect(result.cardCount).toBe(0);
    expect(result.toolText).toBe(false);
    expect(result.promptTurns).toBe(1);
  });

  test('legacy text-only stream renders the exact pre-capture DOM classes', async ({ page }) => {
    await buildHostAndView(page, 'meta-cards-legacy');
    const result = await page.evaluate(() => {
      const convView = window.__metaCardsView;
      populateConversationView(convView, [
        { type: 'user', data: { text: 'Plain prompt with no metadata anywhere', parentUuid: 'u1' }, timestamp: '2026-06-10T12:00:00Z' },
        { type: 'assistant', data: { text: '[Tool: Bash]', parentUuid: 'a1' }, timestamp: '2026-06-10T12:00:01Z' },
        { type: 'summary', data: { type: 'system', text: '[Tool result: Bash]\nok output here' }, timestamp: '2026-06-10T12:00:02Z' },
        { type: 'assistant', data: { text: 'A substantive legacy reply that is long enough to be a key message in the classifier so the DOM shape matches the pre-capture rendering of normal turns end to end.', parentUuid: 'a2' }, timestamp: '2026-06-10T12:00:03Z' },
      ]);
      return {
        toolCards: convView.querySelectorAll('.tool-card').length,
        unknownCards: convView.querySelectorAll('.unknown-kind').length,
        promptTurns: convView.querySelectorAll('.prompt-turn').length,
        toolRow: !!convView.querySelector('[data-parent-uuid="a1"]'),
        legacyGroups: convView.querySelectorAll('.conv-activity-group, .conv-tool-group, .conv-system-group, .review-msg.assistant').length,
      };
    });

    expect(result.toolCards).toBe(0);
    expect(result.unknownCards).toBe(0);
    expect(result.promptTurns).toBe(1);
    expect(result.toolRow).toBe(false);
    expect(result.legacyGroups).toBeGreaterThan(0);
  });
});
