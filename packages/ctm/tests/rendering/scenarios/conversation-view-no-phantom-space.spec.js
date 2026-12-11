// @ts-check
'use strict';

// No phantom spacer above the first visible turn, no `.conversation-gap` element anywhere, and the
// anchor turn drifts by at most 2px per older-page load. Modeled on ./conversation-v3-endpoint.spec.js's
// harness (openCTM + seedProviderRows-style direct-DB seeding + page.evaluate
// against the real client globals).
//
// NOT RUN by the implementer — `public/` is a boot snapshot and the
// implementer does not run a browser (repo convention, CLAUDE.md). The
// controller runs this against a /ctm-dev instance. It asserts the DOM
// actually ships: `.conversation-chrome` is the immediate sibling above
// `.conversation-view`, `.conversation-gap`/`.conversation-status-slot` are
// gone, and `.conversation-older-sentinel` + `.conversation-older-placeholder`
// are the first two children of `.conversation-turn-list`.

const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const Database = require('better-sqlite3');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { commitConversationBatchV2 } = require('../../../lib/conversation-store-v2');
const { getServerInfo } = require('../helpers/dev-server');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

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

// Seeds enough turns to span several older-history pages (the store's
// resident window caps at MAX_RENDERED_TURNS=400).
function seedManyTurns(turnCount) {
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const now = Date.parse('2026-08-10T09:00:00.000Z');
  const items = [];
  for (let index = 0; index < turnCount; index += 1) {
    const turnId = `turn-${index}`;
    items.push({
      stableKey: randomUUID(),
      sessionId,
      turnId,
      kind: 'user_prompt',
      // Admission (packages/shared/conversation-admission.js): a user_prompt is
      // only admissible with provenance 'human'; assistant-side rows must
      // carry ''. Without these the seed throws invalid_provenance.
      provenance: 'human',
      text: `prompt ${index}`,
      provider: 'claude',
      model: null,
      createdAtMs: now + index * 2000,
      positionKey: String(index * 2 + 1).padStart(6, '0'),
    });
    items.push({
      stableKey: randomUUID(),
      sessionId,
      turnId,
      kind: 'assistant_final',
      provenance: '',
      text: `answer ${index}`,
      provider: 'claude',
      model: 'claude-test-model',
      createdAtMs: now + index * 2000 + 1000,
      positionKey: String(index * 2 + 2).padStart(6, '0'),
    });
  }
  withTableDatabases((dbFor) => {
    insertDynamic(dbFor('ctm_sessions'), 'ctm_sessions', {
      id: sessionId,
      provider: 'claude',
      project_path: '/tmp/phantom-space',
      cwd: '/tmp/phantom-space',
      title: 'phantom space fixture',
      created_at: '2026-08-10 09:00:00',
      updated_at: '2026-08-10 09:00:00',
    });
    insertDynamic(dbFor('agent_sessions'), 'agent_sessions', {
      agent_session_id: agentId,
      ctm_session_id: sessionId,
      provider: 'claude',
      project_path: '/tmp/phantom-space',
      jsonl_path: '',
      first_message: 'prompt 0',
      last_user_content: `prompt ${turnCount - 1}`,
      file_size: 0,
      modified_at: '2026-08-10T09:00:01.000Z',
      user_msg_count: turnCount,
      created_at: '2026-08-10 09:00:00',
      updated_at: '2026-08-10 09:00:01',
    });
    commitConversationBatchV2(dbFor('conversation_text_items_v2'), {
      items,
      cursor: {
        sourceId: `claude:${agentId}`,
        provider: 'claude',
        sourceFingerprint: 'phantom-space-fixture',
        byteOffset: items.length,
        sourceSize: items.length,
        parserVersion: 1,
      },
      nowMs: now + turnCount * 2000,
    });
  });
  return { sessionId };
}

async function mountConversationView(page, sessionId) {
  return page.evaluate(async (id) => {
    const host = document.createElement('div');
    host.className = 'term-container active';
    host.dataset.sessionId = id;
    host.style.cssText = 'width:900px;height:480px;position:fixed;left:260px;top:160px;z-index:10000;';
    const view = createConversationView(id);
    view.style.cssText += ';display:flex;height:480px;width:100%;overflow:auto;';
    host.appendChild(view);
    document.getElementById('terminal-area').appendChild(host);
    window.__phantomSpaceHost = host;
    await _primeConversationView(id, view, { force: true, fresh: true });
    // content-visibility:auto cards swap their height estimate for the measured height on first
    // paint, and the older lane may then load a page; let the layout and the lane settle so the
    // reader position measured next is the settled one.
    let last = -1;
    let stableFrames = 0;
    for (let i = 0; i < 120 && stableFrames < 20; i += 1) {
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
      const busy = _conversationOlderLane(id, view)?.state === 'loading';
      stableFrames = (view.scrollHeight === last && !busy) ? stableFrames + 1 : 0;
      last = view.scrollHeight;
    }
    return true;
  }, sessionId);
}

// TWO probes, deliberately separate.
//
// `readPhantomSpaceGeometry` temporarily samples SCROLL TO THE TOP — that is
// the only place a spacer above the first turn can hide — and restores the
// reader before the task ends. It cannot be used to measure anchor stability.
//
// `readAnchorTop` measures the tracked turn's VIEWPORT-relative top at whatever
// scroll position the user is at and NEVER touches scrollTop. Anchor drift is
// the difference between two of these readings across an older-page insert; a
// probe that first scrolled to 0 would report the turn's offset from the top of
// the CONTENT instead, which grows by the height of every prepended page.
async function readPhantomSpaceGeometry(page) {
  return page.evaluate(() => {
    const host = window.__phantomSpaceHost;
    const view = host.querySelector('.conversation-view') || host.querySelector('[data-session-id]');
    const scroller = view;
    const structure = scroller?._ctmConversationStructure;
    const turnList = structure?.turnList;
    const priorScrollTop = scroller?.scrollTop ?? null;
    try {
      scroller.scrollTop = 0;
      const firstTurn = turnList?.querySelector?.('[data-turn-key]');
      const scrollerRect = scroller?.getBoundingClientRect?.();
      const firstTurnRect = firstTurn?.getBoundingClientRect?.();
      const chrome = scroller?._ctmConversationChrome || null;
      const siblings = scroller?.parentElement ? Array.from(scroller.parentElement.children) : [];
      return {
        scrollTop: scroller?.scrollTop ?? null,
        gapCount: document.querySelectorAll('.conversation-gap').length,
        statusSlotCount: document.querySelectorAll('.conversation-status-slot').length,
        chromeIsSiblingAbove: !!chrome && siblings.indexOf(chrome) >= 0 && siblings.indexOf(chrome) + 1 === siblings.indexOf(scroller),
        chromeInsideScroller: !!scroller?.querySelector?.('.conversation-chrome'),
        firstChildClass: turnList?.children?.[0]?.className || null,
        secondChildClass: turnList?.children?.[1]?.className || null,
        placeholderHidden: turnList?.children?.[1]?.hidden ?? null,
        firstContentIsTurn: !!turnList?.children?.[2]?.dataset?.turnKey,
        topGapPx: scrollerRect && firstTurnRect ? firstTurnRect.top - scrollerRect.top : null,
        firstTurnKey: firstTurn?.dataset?.turnKey || null,
      };
    } finally {
      if (scroller && priorScrollTop != null) scroller.scrollTop = priorScrollTop;
    }
  });
}

// Read-only: reports the tracked turn's top relative to the SCROLLER VIEWPORT,
// without changing scrollTop. `key` is the stable data-turn-key captured before
// the load — never "the first turn", which is a different turn once a page is
// prepended.
async function readAnchorTop(page, key) {
  return page.evaluate((turnKey) => {
    const host = window.__phantomSpaceHost;
    const view = host.querySelector('.conversation-view') || host.querySelector('[data-session-id]');
    const turnList = view?._ctmConversationStructure?.turnList;
    const tracked = turnList?.querySelector?.(`[data-turn-key="${CSS.escape(turnKey)}"]`);
    if (!tracked) return { found: false, scrollTop: view?.scrollTop ?? null, top: null };
    const viewRect = view.getBoundingClientRect();
    const rect = tracked.getBoundingClientRect();
    return {
      found: true,
      key: tracked.dataset.turnKey,
      scrollTop: view.scrollTop,
      top: rect.top - viewRect.top,
    };
  }, key);
}

// Puts the tracked turn into view at a stable reading position, the way a user
// scrolled up to read it would be, so the next insert is measured from there.
async function scrollTrackedTurnIntoView(page, key) {
  return page.evaluate((turnKey) => {
    const host = window.__phantomSpaceHost;
    const view = host.querySelector('.conversation-view') || host.querySelector('[data-session-id]');
    const turnList = view?._ctmConversationStructure?.turnList;
    const tracked = turnList?.querySelector?.(`[data-turn-key="${CSS.escape(turnKey)}"]`);
    if (!tracked) return false;
    const viewRect = view.getBoundingClientRect();
    const rect = tracked.getBoundingClientRect();
    view.scrollTop = Math.max(0, view.scrollTop + (rect.top - viewRect.top) - 120);
    return true;
  }, key);
}

async function readScrollTop(page) {
  return page.evaluate(() => {
    const host = window.__phantomSpaceHost;
    const view = host.querySelector('.conversation-view') || host.querySelector('[data-session-id]');
    return view?.scrollTop ?? null;
  });
}

async function loadOlderPage(page, sessionId) {
  return page.evaluate(async (id) => {
    const host = window.__phantomSpaceHost;
    const view = host.querySelector('[data-session-id]');
    const lane = _conversationOlderLane(id, view);
    if (!lane) return false;
    await lane.request(null);
    return true;
  }, sessionId);
}

test.describe('Conversation view: no phantom space above the scroller (R9/T-3)', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('after prime, after a tab switch away/back, and after three older-page loads', async ({ page }) => {
    const fixture = seedManyTurns(450);
    await mountConversationView(page, fixture.sessionId);

    // A prime FOLLOWS THE BOTTOM: with 450 turns the scroller must land scrolled
    // down, not at zero. (Asserting scrollTop === 0 straight after prime would
    // pass trivially on a broken, empty view.)
    const primeReaderScrollTop = await readScrollTop(page);
    expect(primeReaderScrollTop).toBeGreaterThan(0);

    // PHANTOM-SPACE PROBE (scrolls to the top).
    const afterPrime = await readPhantomSpaceGeometry(page);
    // content-visibility:auto swaps a card's height estimate for its measured
    // height as cards render and unrender, so the restored position may differ by a few pixels.
    expect(Math.abs((await readScrollTop(page)) - primeReaderScrollTop)).toBeLessThanOrEqual(24);
    expect(afterPrime.scrollTop).toBe(0);
    expect(afterPrime.gapCount).toBe(0);
    expect(afterPrime.statusSlotCount).toBe(0);
    expect(afterPrime.chromeIsSiblingAbove).toBe(true);
    expect(afterPrime.chromeInsideScroller).toBe(false);
    expect(afterPrime.firstChildClass).toBe('conversation-older-sentinel');
    expect(afterPrime.secondChildClass).toBe('conversation-older-placeholder');
    expect(afterPrime.placeholderHidden).toBe(true);
    expect(afterPrime.firstContentIsTurn).toBe(true);
    expect(afterPrime.topGapPx).not.toBeNull();
    expect(afterPrime.topGapPx).toBeLessThanOrEqual(24);

    // Tab switch away/back: hide then re-show the host, mirroring the
    // suspend()/resume() lifecycle a real tab switch drives.
    await page.evaluate((id) => {
      const controller = _conversationController(id, null);
      controller?.suspend?.();
    }, fixture.sessionId);
    await page.evaluate((id) => {
      const host = window.__phantomSpaceHost;
      const view = host.querySelector('[data-session-id]');
      const controller = _conversationController(id, view);
      controller?.resume?.(view._ctmConversationStructure || view);
    }, fixture.sessionId);
    const afterTabSwitch = await readPhantomSpaceGeometry(page);
    // content-visibility:auto swaps a card's height estimate for its measured
    // height as cards render and unrender, so the restored position may differ by a few pixels.
    expect(Math.abs((await readScrollTop(page)) - primeReaderScrollTop)).toBeLessThanOrEqual(24);
    expect(afterTabSwitch.gapCount).toBe(0);
    expect(afterTabSwitch.chromeIsSiblingAbove).toBe(true);
    expect(afterTabSwitch.firstChildClass).toBe('conversation-older-sentinel');
    expect(afterTabSwitch.topGapPx).toBeLessThanOrEqual(24);

    // Three older-page loads. The anchor is the turn the reader is on,
    // identified by its STABLE data-turn-key. Each iteration: put it at a
    // reading position, measure it, load, measure again WITHOUT touching
    // scrollTop, then run the phantom-space probe separately.
    const anchorKey = afterTabSwitch.firstTurnKey;
    expect(anchorKey).toBeTruthy();
    for (let i = 0; i < 3; i += 1) {
      expect(await scrollTrackedTurnIntoView(page, anchorKey)).toBe(true);
      const before = await readAnchorTop(page, anchorKey);
      expect(before.found).toBe(true);

      expect(await loadOlderPage(page, fixture.sessionId)).toBe(true);

      const after = await readAnchorTop(page, anchorKey);
      expect(after.found).toBe(true);
      expect(after.key).toBe(anchorKey);
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);

      const geometry = await readPhantomSpaceGeometry(page);
      expect(Math.abs((await readScrollTop(page)) - after.scrollTop)).toBeLessThanOrEqual(24);
      expect(geometry.gapCount).toBe(0);
      expect(geometry.statusSlotCount).toBe(0);
      expect(geometry.firstChildClass).toBe('conversation-older-sentinel');
      expect(geometry.secondChildClass).toBe('conversation-older-placeholder');
      expect(geometry.placeholderHidden).toBe(true);
      expect(geometry.topGapPx).toBeLessThanOrEqual(24);
    }
  });
});
