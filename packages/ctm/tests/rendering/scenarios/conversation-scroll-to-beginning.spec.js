// @ts-check
'use strict';

// Conversation-view turn-addressed history.
//
// A real dev instance serves a seeded 40-turn session through contract v4 (the seed goes through the
// real store writer, so the turn index is the real one). The Conv view is mounted in a host div
// (a seeded session has no Conv tab in the app shell without spawning a provider process) and the
// real client -- store, lane, projection, builder -- runs against the real server:
//   - scroll to the top repeatedly until "Beginning of conversation";
//   - 40 turn nodes (39 prompt cards + 1 compaction divider), no empty header, no "Continued turn",
//     no "N replies", the queued second prompt reads "No separate response";
//   - the viewport stays anchored across every older-page prepend;
//   - a live prompt gets a card with a header, attached by turnId, and a late answer folds into its
//     own turn even though a newer turn exists;
//   - the outline lists 40 turns and a click on ordinal 3 lands its card in view.

const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const Database = require('better-sqlite3');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { commitConversationBatchV2 } = require('../../../lib/conversation-store-v2');
const { getServerInfo } = require('../helpers/dev-server');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const TURN_COUNT = 40;
const COMPACT_TURN = 20;
const QUEUED_TURN = 30;

function insertDynamic(db, table, values) {
  const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
  const keys = Object.keys(values).filter(key => columns.has(key));
  if (!keys.length) throw new Error(`Cannot seed missing table ${table}`);
  db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(key => `@${key}`).join(', ')})`)
    .run(values);
}

function withTableDatabases(callback) {
  const basePath = path.join(getServerInfo().dataDir, 'task-manager.db');
  const paths = new Set([
    resolveTableDbPath('ctm_sessions', basePath),
    resolveTableDbPath('agent_sessions', basePath),
    resolveTableDbPath('conversation_text_items_v2', basePath),
  ]);
  const databases = new Map([...paths].map(dbPath => [dbPath, new Database(dbPath)]));
  const dbFor = table => databases.get(resolveTableDbPath(table, basePath));
  try {
    return callback(dbFor);
  } finally {
    for (const db of databases.values()) db.close();
  }
}

// 40 turns: turn 20 is a typed /compact with its summary (kind:'compaction'), turn 30 is a prompt
// with no answer of its own (the queued second prompt: turn 31's answers follow), the rest have a
// prompt and an answer.
function seedSession() {
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const now = Date.parse('2026-08-10T09:00:00.000Z');
  const items = [];
  let position = 0;
  const push = (turnId, kind, provenance, text, atMs) => {
    position += 1;
    items.push({
      stableKey: randomUUID(), sessionId, turnId, kind, provenance, text, provider: 'claude',
      model: provenance === '' && kind !== 'user_prompt' ? 'claude-test-model' : null,
      createdAtMs: atMs, positionKey: String(position).padStart(6, '0'),
    });
  };
  for (let index = 0; index < TURN_COUNT; index += 1) {
    const turnId = `turn-${index}`;
    const at = now + index * 60_000;
    if (index === COMPACT_TURN) {
      push(turnId, 'user_prompt', 'human', '/compact', at);
      push(turnId, 'assistant_context_summary', '', '## Summary\n\n- the earlier conversation, **compacted**', at + 1000);
      continue;
    }
    push(turnId, 'user_prompt', 'human', `prompt ${index}`, at);
    if (index === QUEUED_TURN) continue;
    push(turnId, 'assistant_final', '', `answer ${index}`, at + 1000);
  }
  withTableDatabases((dbFor) => {
    insertDynamic(dbFor('ctm_sessions'), 'ctm_sessions', {
      id: sessionId, provider: 'claude', project_path: '/tmp/scroll-beginning', cwd: '/tmp/scroll-beginning',
      title: 'scroll to beginning fixture', created_at: '2026-08-10 09:00:00', updated_at: '2026-08-10 09:00:00',
    });
    insertDynamic(dbFor('agent_sessions'), 'agent_sessions', {
      agent_session_id: agentId, ctm_session_id: sessionId, provider: 'claude', project_path: '/tmp/scroll-beginning',
      jsonl_path: '', first_message: 'prompt 0', last_user_content: `prompt ${TURN_COUNT - 1}`, file_size: 0,
      modified_at: '2026-08-10T09:00:01.000Z', user_msg_count: TURN_COUNT,
      created_at: '2026-08-10 09:00:00', updated_at: '2026-08-10 09:00:01',
    });
    commitConversationBatchV2(dbFor('conversation_text_items_v2'), {
      items,
      cursor: {
        sourceId: `claude:${agentId}`, provider: 'claude', sourceFingerprint: 'scroll-to-beginning-fixture',
        byteOffset: items.length, sourceSize: items.length, parserVersion: 1,
      },
      nowMs: now + TURN_COUNT * 60_000,
    });
  });
  return { sessionId };
}

async function mountConversationView(page, sessionId) {
  await page.evaluate(async (id) => {
    // A background tab suspends the client by design; this spec drives the visible surface.
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    // The seeded session is not a live tab: the app's session-list cleanup would dispose its timeline.
    window._resetPrimingState = function () {};
    const host = document.createElement('div');
    host.className = 'term-container active';
    host.dataset.sessionId = id;
    host.style.cssText = 'width:900px;height:520px;position:fixed;left:260px;top:120px;z-index:10000;display:flex;flex-direction:column;background:#111;';
    const view = createConversationView(id);
    view.style.cssText += ';display:flex;flex:1 1 auto;min-height:0;width:100%;overflow:auto;';
    host.appendChild(view);
    document.getElementById('terminal-area').appendChild(host);
    window.__scrollBeginningHost = host;
    window.__scrollBeginningView = view;
    await _primeConversationView(id, view, { force: true, fresh: true });
  }, sessionId);
}

// Anchor probe: a rAF loop remembers the first visible turn and its top RELATIVE TO THE SCROLLER (so
// chrome above the scroller cannot skew it); when a prepend changes the first turn node, the
// remembered turn is measured again 500 ms later with no input in between.
async function installAnchorProbe(page) {
  await page.evaluate(() => {
    const view = window.__scrollBeginningView;
    const list = view._ctmConversationStructure.turnList;
    const probe = { deltas: [], prepends: 0, pending: 0, last: null, settleMs: 500 };
    const turnNodes = () => Array.from(list.children).filter(node => node.dataset && node.dataset.turnId);
    const firstVisible = () => {
      const viewRect = view.getBoundingClientRect();
      for (const node of turnNodes()) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > viewRect.top + 1) return { id: node.dataset.turnId, top: rect.top - viewRect.top };
      }
      return null;
    };
    const tick = () => { probe.last = firstVisible(); requestAnimationFrame(tick); };
    tick();
    let firstId = (turnNodes()[0] || {}).dataset?.turnId;
    new MutationObserver(() => {
      const nowFirst = (turnNodes()[0] || {}).dataset?.turnId;
      if (nowFirst === firstId) return;
      firstId = nowFirst;
      const ref = probe.last;
      probe.prepends += 1;
      if (!ref) return;
      probe.pending += 1;
      setTimeout(() => {
        const node = list.querySelector(`[data-turn-id="${CSS.escape(ref.id)}"]`);
        const viewRect = view.getBoundingClientRect();
        const top = node ? (node.getBoundingClientRect().top - viewRect.top) : null;
        probe.deltas.push(node ? Math.abs(top - ref.top) : 9999);
        probe.pending -= 1;
      }, probe.settleMs); // in-page probe delay (browser timer, not a runner timer)
    }).observe(list, { childList: true });
    window.__anchorProbe = probe;
  });
}

// The older lane is idle, no page request is in flight and every anchor sample has been taken.
async function settled(page, sessionId) {
  await page.waitForFunction((id) => {
    const view = window.__scrollBeginningView;
    const lane = _conversationOlderLane(id, view);
    const controller = _conversationController(id, view);
    return window.__anchorProbe.pending === 0
      && controller.diagnostics().pendingRequestCount === 0
      && (!lane || lane.state !== 'loading');
  }, sessionId);
}

// The scroller has stopped moving: scrollTop is unchanged for four consecutive animation frames (a
// DOM condition, not a delay). A wheel step animates for a while, so anything sampled before this
// holds would measure the animation, not the page's anchoring.
async function scrollIdle(page) {
  await page.evaluate(() => new Promise((resolve) => {
    const view = window.__scrollBeginningView;
    let last = view.scrollTop;
    let stable = 0;
    const tick = () => {
      if (view.scrollTop === last) stable += 1;
      else { stable = 0; last = view.scrollTop; }
      if (stable >= 4) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
}

// One scroll step up as an INSTANT scroll of the scroller (a scroll event like any other; no
// compositor wheel animation). The anchor probe compares a turn's position before and 500 ms after a
// prepend: with an animated wheel step still running through that window the probe would measure the
// animation (200-500 px), not the anchoring, so this test steps instantly and the real wheel is
// exercised by the second test, which asserts reachability rather than pixels.
async function scrollUpInstant(page, dy) {
  const box = await page.evaluate(() => {
    const rect = window.__scrollBeginningView.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(box.x, box.y);
  await page.evaluate((delta) => {
    const view = window.__scrollBeginningView;
    view.scrollTo({ top: Math.max(0, view.scrollTop - delta), behavior: 'instant' });
  }, dy);
}

async function turnNodeCount(page) {
  return page.evaluate(() => window.__scrollBeginningView._ctmConversationStructure.turnList
    .querySelectorAll(':scope > [data-turn-id]').length);
}

async function edgeText(page) {
  return page.evaluate(() => {
    const view = window.__scrollBeginningView;
    const chrome = view._ctmConversationChrome;
    return String((chrome && chrome.textContent) || '');
  });
}

test.describe('Conversation view: scroll to the beginning, card truth, outline', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('40 turns are reachable by scrolling, every card has a header, and a live prompt attaches by turnId', async ({ page }) => {
    const { sessionId } = seedSession();
    await mountConversationView(page, sessionId);
    // No explicit poll deadline: expect.timeout (playwright.config.js:28, 60000) owns it.
    await expect.poll(() => turnNodeCount(page)).toBeGreaterThan(0);
    expect(await turnNodeCount(page)).toBeLessThan(TURN_COUNT);

    // Scroll up repeatedly (real wheel input over the scroller) until the server says "Beginning of
    // conversation". Every prepend must leave the turn the reader was on where it was.
    await installAnchorProbe(page);
    let guard = 0;
    while (!/Beginning of conversation/.test(await edgeText(page)) && guard < 80) {
      guard += 1;
      await scrollUpInstant(page, 500);
      await scrollIdle(page);
      // No input while a prepend is in flight or being measured: the reader must be untouched
      // between the two samples.
      await settled(page, sessionId);
    }
    expect(await edgeText(page)).toMatch(/Beginning of conversation/);
    await settled(page, sessionId);
    const probe = await page.evaluate(() => ({ deltas: window.__anchorProbe.deltas, prepends: window.__anchorProbe.prepends }));
    expect(probe.prepends).toBeGreaterThanOrEqual(2);
    expect(probe.deltas.length).toBe(probe.prepends);
    for (const delta of probe.deltas) expect(delta).toBeLessThanOrEqual(2);

    const facts = await page.evaluate(() => {
      const list = window.__scrollBeginningView._ctmConversationStructure.turnList;
      const nodes = Array.from(list.children).filter(child => child.dataset && child.dataset.turnId);
      const cards = nodes.filter(node => node.classList.contains('prompt-turn'));
      const dividers = nodes.filter(node => node.classList.contains('conversation-compaction'));
      return {
        nodes: nodes.length,
        cards: cards.length,
        dividers: dividers.length,
        emptyHeads: list.querySelectorAll('.prompt-turn-head-main:empty').length,
        continued: (list.textContent.match(/Continued turn/g) || []).length,
        replies: (list.textContent.match(/\d+ repl(?:y|ies)/g) || []).length,
        dividerText: dividers[0] ? dividers[0].querySelector('.conversation-compaction-divider').textContent : '',
        summaryText: dividers[0] ? dividers[0].querySelector('.conversation-compaction-summary-body').textContent : '',
        summaryOpen: dividers[0] ? dividers[0].querySelector('.conversation-compaction-summary').open : null,
        queuedBody: (() => {
          const node = cards.find(card => card.dataset.turnId === 'turn-30');
          const empty = node && node.querySelector('.prompt-turn-empty');
          return empty ? empty.textContent : null;
        })(),
        queuedHeader: (() => {
          const node = cards.find(card => card.dataset.turnId === 'turn-30');
          return node ? node.querySelector('.prompt-turn-head-main').textContent : '';
        })(),
        order: nodes.map(node => node.dataset.turnId),
      };
    });
    expect(facts.nodes).toBe(TURN_COUNT);
    expect(facts.cards).toBe(TURN_COUNT - 1);
    expect(facts.dividers).toBe(1);
    expect(facts.emptyHeads).toBe(0);
    expect(facts.continued).toBe(0);
    expect(facts.replies).toBe(0);
    expect(facts.dividerText).toMatch(/^Context compacted · /);
    expect(facts.summaryText).toContain('the earlier conversation');
    expect(facts.summaryOpen).toBe(false);
    expect(facts.queuedHeader).toContain('prompt 30');
    expect(facts.queuedBody).toBe('No separate response');
    expect(facts.order).toEqual(Array.from({ length: TURN_COUNT }, (_v, index) => `turn-${index}`));

    // A live prompt: a card with a header, attached by turnId (not appended to "the last turn").
    await page.evaluate((id) => {
      handleStreamMessage({
        type: 'stream-event', ctmSessionId: id, sessionId: id, id: 'live-prompt-1', turnId: 'live-turn-1',
        kind: 'user_prompt', provenance: 'human', timestamp: new Date().toISOString(),
        data: { type: 'user', text: 'a live prompt typed right now' },
      });
    }, sessionId);
    await expect.poll(() => page.evaluate(() => !!window.__scrollBeginningView._ctmConversationStructure.turnList
      .querySelector('[data-turn-id="live-turn-1"]'))).toBe(true);
    const live = await page.evaluate(() => {
      const node = window.__scrollBeginningView._ctmConversationStructure.turnList.querySelector('[data-turn-id="live-turn-1"]');
      return { head: node.querySelector('.prompt-turn-head-main').textContent, key: node.dataset.turnKey };
    });
    expect(live.head).toContain('a live prompt typed right now');
    expect(live.key).toBe('turn:live-turn-1');

    // A late answer for the OLDER turn arrives after the newer prompt: it folds into turn-39.
    await page.evaluate((id) => {
      handleStreamMessage({
        type: 'stream-event', ctmSessionId: id, sessionId: id, id: 'late-answer-1', turnId: 'turn-39',
        kind: 'assistant_final', timestamp: new Date().toISOString(),
        data: { type: 'assistant', text: 'a late extra answer for turn 39' },
      });
    }, sessionId);
    await expect.poll(() => page.evaluate(() => {
      const node = window.__scrollBeginningView._ctmConversationStructure.turnList.querySelector('[data-turn-id="turn-39"]');
      return !!node && node.textContent.includes('a late extra answer for turn 39');
    })).toBe(true);
    expect(await page.evaluate(() => window.__scrollBeginningView._ctmConversationStructure.turnList
      .querySelector('[data-turn-id="live-turn-1"]').textContent.includes('a late extra answer'))).toBe(false);
  });

  test('the outline lists every turn and a click on ordinal 3 lands its card; scrolling works both ways from there', async ({ page }) => {
    const { sessionId } = seedSession();
    await mountConversationView(page, sessionId);
    await expect.poll(() => turnNodeCount(page)).toBeGreaterThan(0);

    const panel = page.locator('.conversation-outline');
    await expect(panel.locator('summary')).toHaveText(`Outline · ${TURN_COUNT} turns`);
    await panel.locator('summary').click();
    await expect(panel.locator('.conversation-outline-row')).toHaveCount(TURN_COUNT);
    const target = panel.locator('.conversation-outline-row[data-ordinal="3"]');
    await expect(target).toContainText('prompt 3');
    expect(await page.evaluate(() => !!window.__scrollBeginningView._ctmConversationStructure.turnList
      .querySelector('[data-turn-id="turn-3"]'))).toBe(false);

    await target.click();
    await expect.poll(() => page.evaluate(() => {
      const view = window.__scrollBeginningView;
      const node = view._ctmConversationStructure.turnList.querySelector('[data-turn-id="turn-3"]');
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      const viewRect = view.getBoundingClientRect();
      return rect.bottom > viewRect.top && rect.top < viewRect.bottom;
    })).toBe(true);

    // Both directions still work from the landed position (real wheel input going up): each poll
    // turn wheels once and reports whether the first turn is resident; the condition, not a count
    // of steps or a delay, ends the loop.
    await expect.poll(async () => {
      const box = await page.evaluate(() => {
        const rect = window.__scrollBeginningView.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.move(box.x, box.y);
      await page.mouse.wheel(0, -600);
      return page.evaluate(() => !!window.__scrollBeginningView._ctmConversationStructure.turnList
        .querySelector('[data-turn-id="turn-0"]'));
    }, { intervals: [150, 250, 500] }).toBe(true);
    // ...and down: drive the scroller to its bottom until the newest turn is resident.
    await expect.poll(() => page.evaluate(() => {
      const view = window.__scrollBeginningView;
      view.scrollTop = view.scrollHeight;
      return !!view._ctmConversationStructure.turnList.querySelector('[data-turn-id="turn-39"]');
    }), { intervals: [150, 250, 500] }).toBe(true);
  });
});
