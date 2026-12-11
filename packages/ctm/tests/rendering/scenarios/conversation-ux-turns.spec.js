// @ts-check
'use strict';

// Conv view UX — turn cards.
// Browser proof of: the latest turn opens and others stay collapsed; each collapsed turn shows
// at most two lines of its final answer; a user-collapsed latest turn stays collapsed across
// a full re-prime, through DisclosureState; one border per turn; content ≤ 1100 px wide in a
// wide window; pills wrap under the prompt in a narrow Conv view; "Thinking 3" has its space;
// turns are a named log of named articles; Enter/Space toggles a focused turn header with
// aria-expanded. Seeding is the direct-DB pattern of
// ./conversation-view-no-phantom-space.spec.js.

const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const Database = require('better-sqlite3');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { commitConversationBatchV2 } = require('../../../lib/conversation-store-v2');
const { getServerInfo } = require('../helpers/dev-server');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const TURNS = 6;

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

// Each turn: a prompt, three reasoning rows ("Thinking 3"), and a long final answer (so the
// two-line clamp has something to clamp).
function seedTurns() {
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const now = Date.parse('2026-08-10T09:00:00.000Z');
  const items = [];
  let position = 0;
  const push = (turnId, kind, text, at) => {
    position += 1;
    items.push({
      stableKey: randomUUID(), sessionId, turnId, kind,
      provenance: kind === 'user_prompt' ? 'human' : '',
      text, provider: 'claude', model: kind === 'user_prompt' ? null : 'claude-test-model',
      createdAtMs: at, positionKey: String(position).padStart(6, '0'),
    });
  };
  for (let index = 0; index < TURNS; index += 1) {
    const turnId = `ux-turn-${index}`;
    const at = now + index * 60000;
    push(turnId, 'user_prompt', `prompt ${index}: please update the store and rerun the tests`, at);
    for (let r = 0; r < 3; r += 1) push(turnId, 'assistant_reasoning', `thinking ${index}.${r}`, at + 1000 + r);
    push(turnId, 'assistant_final', `**Answer ${index}.** ` + 'Updated the store index and re-ran the tests; the pager suite passes again. '.repeat(6), at + 17000);
  }
  withTableDatabases((dbFor) => {
    insertDynamic(dbFor('ctm_sessions'), 'ctm_sessions', {
      id: sessionId, provider: 'claude', project_path: '/tmp/conv-ux-turns', cwd: '/tmp/conv-ux-turns',
      title: 'conv ux turns fixture', created_at: '2026-08-10 09:00:00', updated_at: '2026-08-10 09:00:00',
    });
    insertDynamic(dbFor('agent_sessions'), 'agent_sessions', {
      agent_session_id: agentId, ctm_session_id: sessionId, provider: 'claude', project_path: '/tmp/conv-ux-turns',
      jsonl_path: '', first_message: 'prompt 0', last_user_content: `prompt ${TURNS - 1}`, file_size: 0,
      modified_at: '2026-08-10T09:00:01.000Z', user_msg_count: TURNS,
      created_at: '2026-08-10 09:00:00', updated_at: '2026-08-10 09:00:01',
    });
    commitConversationBatchV2(dbFor('conversation_text_items_v2'), {
      items,
      cursor: {
        sourceId: `claude:${agentId}`, provider: 'claude', sourceFingerprint: 'conv-ux-turns-fixture',
        byteOffset: items.length, sourceSize: items.length, parserVersion: 1,
      },
      nowMs: now + TURNS * 60000,
    });
  });
  return { sessionId };
}

// Mount a Conv view of `width` px and prime it; resolve once the layout stopped changing.
async function mountConversationView(page, sessionId, width) {
  await page.evaluate(async ({ id, w }) => {
    document.getElementById('conv-ux-turns-host')?.remove();
    const host = document.createElement('div');
    host.id = 'conv-ux-turns-host';
    host.className = 'term-container active';
    host.dataset.sessionId = id;
    host.style.cssText = `width:${w}px;height:640px;position:fixed;left:0;top:60px;z-index:10000;`;
    const view = createConversationView(id);
    view.style.cssText += ';display:flex;height:640px;width:100%;overflow:auto;';
    host.appendChild(view);
    document.getElementById('terminal-area').appendChild(host);
    await _primeConversationView(id, view, { force: true, fresh: true });
    let last = -1;
    let stable = 0;
    for (let i = 0; i < 120 && stable < 10; i += 1) {
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
      stable = view.scrollHeight === last ? stable + 1 : 0;
      last = view.scrollHeight;
    }
  }, { id: sessionId, w: width });
}

async function reprime(page, sessionId) {
  await page.evaluate(async (id) => {
    const view = document.querySelector('#conv-ux-turns-host .conversation-view');
    await _primeConversationView(id, view, { force: true, fresh: true });
  }, sessionId);
}

async function readTurns(page) {
  return page.evaluate(() => {
    const view = document.querySelector('#conv-ux-turns-host .conversation-view');
    const list = view.querySelector('.conversation-turn-list');
    const turns = Array.from(list.querySelectorAll('.prompt-turn:not(.setup-turn)'));
    return {
      logRole: list.getAttribute('role'),
      logLabel: list.getAttribute('aria-label'),
      listWidth: list.getBoundingClientRect().width,
      turns: turns.map((turn) => {
        const header = turn.querySelector('.prompt-turn-header');
        const preview = turn.querySelector('.prompt-turn-answer-preview');
        const prompt = turn.querySelector('.prompt-turn-prompt');
        const previewStyle = preview ? getComputedStyle(preview) : null;
        const promptStyle = prompt ? getComputedStyle(prompt) : null;
        const meta = turn.querySelector('.prompt-turn-meta').getBoundingClientRect();
        const main = turn.querySelector('.prompt-turn-head-main').getBoundingClientRect();
        return {
          key: turn.dataset.turnKey,
          role: turn.getAttribute('role'),
          label: turn.getAttribute('aria-label'),
          expanded: turn.classList.contains('expanded'),
          ariaExpanded: header.getAttribute('aria-expanded'),
          describedBy: header.getAttribute('aria-describedby'),
          previewId: preview ? preview.id : null,
          previewVisible: !!(preview && preview.offsetParent && preview.getBoundingClientRect().height > 0),
          previewLines: previewStyle && preview.getBoundingClientRect().height > 0
            ? Math.round(preview.getBoundingClientRect().height / parseFloat(previewStyle.lineHeight)) : 0,
          previewText: preview ? preview.textContent : '',
          promptBorderLeft: promptStyle ? promptStyle.borderLeftWidth : null,
          promptBg: promptStyle ? promptStyle.backgroundColor : null,
          turnBorderLeft: getComputedStyle(turn).borderLeftWidth,
          thinkingText: turn.querySelector('.thinking-badge')?.innerText || '',
          metaBelowMain: meta.top >= main.bottom - 1,
        };
      }),
    };
  });
}

test.describe('Conv view UX: turn cards', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('latest turn open, previews on collapsed turns, named log + articles, keyboard toggles, owner choice survives a re-prime', async ({ page }) => {
    await page.setViewportSize({ width: 1800, height: 900 });
    const { sessionId } = seedTurns();
    await mountConversationView(page, sessionId, 1700);

    const first = await readTurns(page);
    expect(first.logRole).toBe('log');
    expect(first.logLabel).toBe('Conversation');
    expect(first.turns.length).toBe(TURNS);
    expect(first.listWidth).toBeLessThanOrEqual(1100);
    const latest = first.turns[first.turns.length - 1];
    expect(latest.expanded).toBe(true);
    expect(latest.ariaExpanded).toBe('true');
    expect(latest.previewVisible, 'an expanded turn shows its full answer, not the preview').toBe(false);
    for (const turn of first.turns.slice(0, -1)) {
      expect(turn.expanded, turn.key).toBe(false);
      expect(turn.previewVisible, turn.key).toBe(true);
      expect(turn.previewLines, turn.key).toBeGreaterThanOrEqual(1);
      expect(turn.previewLines, turn.key).toBeLessThanOrEqual(2);
      expect(turn.previewText, turn.key).toMatch(/^Agent Answer \d\. Updated the store index/);
      expect(turn.describedBy, turn.key).toBe(turn.previewId);
    }
    for (const turn of first.turns) {
      expect(turn.role, turn.key).toBe('article');
      expect(turn.label, turn.key).toMatch(/^You, (\d{1,2}:\d{2} [AP]M|[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M)$/);
      expect(turn.promptBorderLeft, turn.key).toBe('0px'); // no inner prompt border/accent
      expect(turn.promptBg, turn.key).toBe('rgba(0, 0, 0, 0)');
      expect(turn.turnBorderLeft, turn.key).toBe('3px');
      expect(turn.thinkingText.replace(/\s+/g, ' ').trim(), turn.key).toBe('Thinking 3');
      expect(turn.metaBelowMain, `${turn.key}: wide, the pills sit in the header row`).toBe(false);
    }

    // Keyboard — focus a collapsed turn's header, Enter opens it, Space closes it.
    const secondHeader = page.locator('#conv-ux-turns-host .prompt-turn:not(.setup-turn) .prompt-turn-header').nth(1);
    await secondHeader.focus();
    await page.keyboard.press('Enter');
    await expect(secondHeader).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press(' ');
    await expect(secondHeader).toHaveAttribute('aria-expanded', 'false');

    // The owner collapses the latest turn; a full re-prime re-mints it collapsed.
    const latestHeader = page.locator('#conv-ux-turns-host .prompt-turn:not(.setup-turn) .prompt-turn-header').last();
    await latestHeader.locator('.prompt-turn-meta').click();
    await expect(latestHeader).toHaveAttribute('aria-expanded', 'false');
    await reprime(page, sessionId);
    const after = await readTurns(page);
    const latestAfter = after.turns[after.turns.length - 1];
    expect(latestAfter.key).toBe(latest.key);
    expect(latestAfter.expanded).toBe(false);
    expect(latestAfter.previewVisible).toBe(true);
  });

  test('narrow Conv view: the pills wrap under the prompt instead of a 118 px column', async ({ page }) => {
    const { sessionId } = seedTurns();
    await mountConversationView(page, sessionId, 700);
    const { turns } = await readTurns(page);
    expect(turns.length).toBe(TURNS);
    for (const turn of turns) expect(turn.metaBelowMain, turn.key).toBe(true);
  });
});
