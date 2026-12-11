'use strict';

// Regression: the Conversation tab duplicated a streaming assistant turn — a stale-cache
// PARTIAL (served without parentUuid by the large-session stale-cache path) sat above the
// live FINAL because the live _update could not match the primed row (no data-parent-uuid)
// and the fingerprint differed (partial text != final text). The fix supersedes a stranded
// prefix sibling instead of appending a duplicate.
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { buildConversationV4Page } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

const PARTIAL = 'A note on the earlier claim. First — a correction.\n\n## The earlier wording was wrong\n\n'
  + 'I said the tool already syncs every change. '.repeat(8); // > 200 chars, a streaming prefix
const FINAL = PARTIAL + '\n\nThe change: a local guard that checks the file list first. '.repeat(6);

async function mountAndPrime(page, sid, assistantMsg) {
  await page.route('**/api/session/messages**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildConversationV4Page([
        { role: 'user', text: 'why is it bad', id: 'spd-user', timestamp: '2026-06-06T02:26:00Z' },
        assistantMsg, // the stale-cache partial (an old-parser cache blob: no stable id of its own)
      ], { status: 'ready' })),
    });
  });
  await page.evaluate(async (sessionId) => {
    const area = document.getElementById('terminal-area');
    const container = document.createElement('div');
    container.className = 'term-container active';
    container.dataset.sessionId = sessionId;
    container.style.cssText = 'display:flex;flex-direction:column;width:960px;height:520px;position:relative;';
    const toolbar = document.createElement('div');
    toolbar.className = 'session-toolbar';
    toolbar.appendChild(createViewToggle(sessionId));
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    xterm.style.cssText = 'display:none;flex:1;';
    const conv = createConversationView(sessionId);
    conv.style.display = 'flex';
    container.appendChild(toolbar);
    container.appendChild(xterm);
    container.appendChild(conv);
    area.appendChild(container);
    window._ctmState.sessions.set(sessionId, { id: sessionId, container, meta: { cmd: 'claude' }, term: { focus() {} } });
    await _primeConversationView(sessionId, conv, { force: true });
  }, sid);
}

test.describe('Conversation streaming partial dedup', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('a live final turn supersedes a stale cached partial that lacks parentUuid (no duplicate)', async ({ page }) => {
    const sid = 'browser-streaming-partial-dedup';
    // Stale large-session cache: a PARTIAL of the still-streaming assistant turn, no parentUuid.
    await mountAndPrime(page, sid, { role: 'assistant', text: PARTIAL, timestamp: '2026-06-06T02:27:00.500Z' });

    const conversation = page.locator(`.term-container[data-session-id="${sid}"] .conversation-view`);
    await expect(conversation.locator('.review-msg.assistant')).toHaveCount(1); // the primed partial

    // The live stream then delivers the FINAL turn (with its real parentUuid, later timestamp).
    await page.evaluate(({ sessionId, text }) => {
      handleStreamMessage({
        type: 'stream-event', sessionId, ctmSessionId: sessionId, eventType: 'assistant',
        data: { type: 'assistant', text, parentUuid: 'spd-assistant' }, timestamp: '2026-06-06T02:27:02Z',
      });
    }, { sessionId: sid, text: FINAL });

    // Exactly one assistant row, showing the FINAL text — not a partial stranded above the full copy.
    await expect(conversation.locator('.review-msg.assistant')).toHaveCount(1);
    await expect(conversation).toContainText('The change: a local guard that checks the file list first');
    // The partial's text is ABSENT as a second copy (a partial stacked above its own final still
    // reads as one card, so count the text itself): the unique heading appears exactly once in the
    // transcript. The turn-header answer preview (`.prompt-turn-answer-preview`) repeats the
    // answer's opening as its own text by design, so count the text OUTSIDE it — otherwise a single
    // correct turn reads as two copies (its preview plus its body). The preview is CSS-hidden while
    // the latest turn is expanded, but `textContent` still sees it.
    const copies = await conversation.evaluate((el) => {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('.prompt-turn-answer-preview').forEach((node) => node.remove());
      return (clone.textContent.match(/The earlier wording was wrong/g) || []).length;
    });
    expect(copies).toBe(1);
    // The preview must not be a SECOND row: exactly one turn with the answer card, and at most one
    // preview for it. (The preview text itself is the answer's first 280 chars, which are identical
    // for PARTIAL and FINAL here — PARTIAL already exceeds 280 characters before FINAL diverges — so
    // the preview text cannot tell the two apart; the FINAL-vs-PARTIAL proof is the row count plus
    // the "The fix: a pre-push guard hook" assertion above.)
    await expect(conversation.locator('.review-msg.assistant')).toHaveCount(1);
    await expect(conversation.locator('.prompt-turn-answer-preview')).toHaveCount(1);
  });

  test('two genuinely different assistant turns are NOT collapsed', async ({ page }) => {
    const sid = 'browser-streaming-distinct-turns';
    await mountAndPrime(page, sid, { role: 'assistant', text: 'A'.repeat(600), timestamp: '2026-06-06T02:27:00.500Z' });
    const conversation = page.locator(`.term-container[data-session-id="${sid}"] .conversation-view`);
    await expect(conversation.locator('.review-msg.assistant')).toHaveCount(1);

    await page.evaluate((sessionId) => {
      handleStreamMessage({
        type: 'stream-event', sessionId, ctmSessionId: sessionId, eventType: 'assistant',
        data: { type: 'assistant', text: 'B'.repeat(600), parentUuid: 'distinct-assistant' }, timestamp: '2026-06-06T02:27:02Z',
      });
    }, sid);

    // Different content (not a prefix) → both kept. Contract v4 folds consecutive answers of one turn
    // into ONE answer card, so the proof is that both texts are present, not two cards.
    await expect(conversation).toContainText('B'.repeat(600));
    await expect(conversation).toContainText('A'.repeat(600));
  });
});
