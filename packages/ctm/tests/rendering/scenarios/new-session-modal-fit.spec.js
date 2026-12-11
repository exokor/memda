// @ts-check
'use strict';

// The new-session modal must fit the viewport and scroll.
//
// The bug this pins: #new-session-modal had no height cap and no scroll container, so with 8 agents
// and 4+ machines the Create button was painted below the fold. These
// cases open the REAL dialog in a real browser at three viewports — 1280×720, 1440×900
// and 390×844 — with 8 agents and 6 stub machines, and measure it.
//
// The assertion that matters: the Create button's box is inside the viewport AND below #topbar's
// bottom edge. The 44 px top bar is not part of the overlay's box, so a dialog painted under it
// is a regression, and so is a Create button whose bottom edge is off-screen.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const VIEWPORTS = [
  { name: '1280x720 (13" laptop)', width: 1280, height: 720 },
  { name: '1440x900 (tall desktop)', width: 1440, height: 900 },
  { name: '390x844 (phone)', width: 390, height: 844 },
];

// 8 agents. The grid renders AGENT_DEFS (public/js/new-session-agent-grid.js) — all eight cards,
// whatever the payload says; the paths below keep every PATH-detected card in its "available" state.
const AGENT_PAYLOAD = {
  ok: true,
  agents: {
    claude: { available: true, path: '/usr/local/bin/claude' },
    codex: { available: true, path: '/opt/homebrew/bin/codex' },
    opencode: { available: true, path: '/opt/homebrew/bin/opencode' },
    memda: { available: true, path: '/usr/local/bin/memda' },
    'cursor-agent': { available: true, path: '/opt/homebrew/bin/cursor-agent' },
    gemini: { available: true, path: '/opt/homebrew/bin/gemini' },
  },
};

// 6 stub machines. With MACHINE_PICKER_CARD_LIMIT = 4 the grid renders This Mac + the top three +
// the "All machines (N)…" card, and the inline filter mounts (7 > 4) — the crowded state the bug was
// reported in.
function machineRows(count) {
  const rows = [];
  for (let i = 1; i <= count; i += 1) {
    rows.push({
      instanceId: 'box-' + i,
      displayName: 'Box ' + i,
      hostname: 'box-' + i + '.example',
      url: 'http://192.0.2.' + (10 + i) + ':3456',
      health: 'reachable',
      lastSeenAt: Date.now() - 60000,
    });
  }
  return rows;
}

const json = (route, body) => route.fulfill({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

async function stubModalApis(page, opts = {}) {
  const count = opts.machines === undefined ? 6 : opts.machines;
  await page.route('**/api/machines**', (route) => json(route, { machines: machineRows(count), self: { instanceId: 'ctm_test' } }));
  await page.route('**/api/models/available-agents**', (route) => json(route, AGENT_PAYLOAD));
  if (opts.projects) await page.route('**/api/projects**', (route) => json(route, opts.projects));
}

// Every number the report needs, read in ONE evaluate, so one paint describes all of them.
async function measureDialog(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        top: Math.round(r.top), bottom: Math.round(r.bottom),
        left: Math.round(r.left), right: Math.round(r.right),
        width: Math.round(r.width), height: Math.round(r.height),
      };
    };
    const card = document.querySelector('#ns-agent-grid .ns-agent-card');
    const style = card ? getComputedStyle(card) : null;
    const grid = document.querySelector('#ns-agent-grid');
    const columns = grid
      ? getComputedStyle(grid).gridTemplateColumns.split(/\s+/).filter(Boolean).length
      : 0;
    const body = document.querySelector('#new-session-modal .ns-body');
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      topbar: rect('#topbar'),
      dialog: rect('#new-session-modal .new-session-modal'),
      header: rect('#new-session-modal h3'),
      body: rect('#new-session-modal .ns-body'),
      footer: rect('#new-session-modal .ns-footer'),
      create: rect('#new-session-modal .ns-footer .btn.primary'),
      agentCard: rect('#ns-agent-grid .ns-agent-card'),
      machineCard: rect('#ns-machine-grid .ns-machine-card'),
      cardRow: rect('#ns-machine-grid .ns-machine-card') ? rect('#ns-machine-grid .ns-machine-card').height : null,
      columns,
      rows: columns ? Math.ceil(8 / columns) : 0,
      agentCards: document.querySelectorAll('#ns-agent-grid .ns-agent-card').length,
      machineCards: document.querySelectorAll('#ns-machine-grid .ns-machine-card').length,
      bodyScroll: body
        ? { scrollHeight: Math.round(body.scrollHeight), clientHeight: Math.round(body.clientHeight), scrollTop: Math.round(body.scrollTop) }
        : null,
      cardStyle: style
        ? { flexDirection: style.flexDirection, alignItems: style.alignItems, padding: style.padding, textAlign: style.textAlign }
        : null,
      iconBox: rect('#ns-agent-grid .ns-agent-card .ns-card-icon'),
    };
  });
}

async function openDialog(page) {
  await page.evaluate(() => window.showNewSessionModal());
  await expect(page.locator('#new-session-modal')).toBeVisible();
}

// The crowded state, waited for with web-first assertions (no sleeps): 8 agent cards, the machine
// row of five, and the inline filter above the grid.
async function waitForCrowdedDialog(page, machineCards) {
  await expect(page.locator('#ns-agent-grid .ns-agent-card')).toHaveCount(8);
  await expect(page.locator('#ns-machine-grid .ns-machine-card')).toHaveCount(machineCards);
  await expect(page.locator('#ns-machine-toggle')).toBeVisible();
}

test.describe('new session dialog fits every screen', () => {
  for (const vp of VIEWPORTS) {
    test(`Create is on screen, below the top bar, at ${vp.name}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await stubModalApis(page, { machines: 6 });
      await openCTM(page);
      await openDialog(page);
      // 1 + 6 = 7 > MACHINE_PICKER_CARD_LIMIT: This Mac + the top three + "All machines (N)…".
      await waitForCrowdedDialog(page, 5);
      await expect(page.locator('#ns-machine-filter')).toBeVisible();

      const m = await measureDialog(page);
      console.log(`[new-session-modal-fit] ${vp.name} ${JSON.stringify({
        dialog: m.dialog, body: m.body, bodyScroll: m.bodyScroll, footer: m.footer,
        create: m.create, agentCard: m.agentCard, machineCard: m.machineCard,
        columns: m.columns, rows: m.rows, topbar: m.topbar, cardStyle: m.cardStyle, iconBox: m.iconBox,
      })}`);

      // The Create button is inside the viewport and below the top bar's bottom edge, and the
      // dialog's own top edge is at least 44px from the viewport top.
      expect(m.create.bottom).toBeLessThanOrEqual(m.viewport.height);
      expect(m.create.top).toBeGreaterThanOrEqual(m.topbar.bottom);
      expect(m.dialog.bottom).toBeLessThanOrEqual(m.viewport.height);
      expect(m.dialog.top).toBeGreaterThanOrEqual(m.topbar.bottom);
      expect(m.dialog.top).toBeGreaterThanOrEqual(44);
      // The footer is pinned to the dialog's bottom edge (it never scrolls away).
      expect(m.footer.bottom).toBeLessThanOrEqual(m.dialog.bottom);

      // The BODY is the one scrolling region, and scrolling it moves nothing else. (At 1440x900
      // the 8-agent + 6-machine dialog fits the body exactly — scrollHeight === clientHeight, 673px —
      // so there is nothing to scroll there; the overflow cases are the 1280x720 and phone viewports.)
      if (m.bodyScroll.scrollHeight > m.bodyScroll.clientHeight) {
        const after = await page.evaluate(() => {
          const body = document.querySelector('#new-session-modal .ns-body');
          body.scrollTop = body.scrollHeight;
          const at = (selector) => {
            const r = document.querySelector(selector).getBoundingClientRect();
            return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
          };
          return { scrollTop: Math.round(body.scrollTop), header: at('#new-session-modal h3'), footer: at('#new-session-modal .ns-footer') };
        });
        expect(after.scrollTop).toBeGreaterThan(0);
        expect(after.header.top).toBe(m.header.top);
        expect(after.footer.top).toBe(m.footer.top);
      }
      // Whatever the viewport, the dialog is never taller than what the user can see, and the body is
      // a scroll container (so a future field cannot push Create off-screen again).
      expect(m.dialog.height).toBeLessThanOrEqual(m.viewport.height);
      expect(await page.locator('#new-session-modal .ns-body').evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
    });
  }

  test('at <=900px tall the agent grid is 3 columns of one-line cards', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await stubModalApis(page, { machines: 6 });
    await openCTM(page);
    await openDialog(page);
    await waitForCrowdedDialog(page, 5);

    const m = await measureDialog(page);
    expect(m.columns).toBe(3);
    expect(m.rows).toBeLessThanOrEqual(3);
    expect(m.agentCard.height).toBeLessThanOrEqual(56);
    expect(m.cardStyle.flexDirection).toBe('row');
    expect(m.cardStyle.textAlign).toBe('left');
    expect(m.iconBox.width).toBe(24);
    expect(m.iconBox.height).toBe(24);
    // The machine cards are compact too (the compact rule covers both grids).
    expect(m.machineCard.height).toBeLessThanOrEqual(56);
  });

  test('at 640px wide or narrower the agent grid is 2 columns of one-line cards', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubModalApis(page, { machines: 6 });
    await openCTM(page);
    await openDialog(page);
    await waitForCrowdedDialog(page, 5);

    const m = await measureDialog(page);
    expect(m.columns).toBe(2);
    expect(m.agentCard.height).toBeLessThanOrEqual(56);
    expect(m.cardStyle.flexDirection).toBe('row');
    expect(m.iconBox.width).toBe(24);
  });

  // Tall AND wide keeps today's tiles — the pre-change computed layout (app.css .ns-agent-card:
  // flex-direction column, align-items center, padding 14px 8px 12px, 32px icon).
  test('at 1440x1000 the cards keep today\'s computed layout', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await stubModalApis(page, { machines: 2 });
    await openCTM(page);
    await openDialog(page);
    await waitForCrowdedDialog(page, 3);

    const m = await measureDialog(page);
    expect(m.cardStyle.flexDirection).toBe('column');
    expect(m.cardStyle.alignItems).toBe('center');
    expect(m.cardStyle.padding).toBe('14px 8px 12px');
    // The card itself has never set text-align (the centering lives on its name/sub lines) — so this
    // pins BOTH that the tall card is unchanged AND that the compact block is what changes it.
    expect(m.cardStyle.textAlign).toBe('start');
    expect(m.iconBox.width).toBe(32);
    expect(m.iconBox.height).toBe(32);
    expect(m.agentCard.height).toBeGreaterThan(56);
    // The three lines still stack in the card's own centered column, 4px apart (the compact wrapper).
    const textBox = await page.evaluate(() => {
      const text = document.querySelector('#ns-agent-grid .ns-agent-card .ns-card-text');
      const s = getComputedStyle(text);
      return { flexDirection: s.flexDirection, alignItems: s.alignItems, gap: s.gap };
    });
    expect(textBox).toEqual({ flexDirection: 'column', alignItems: 'center', gap: '4px' });
    // Below the card limit there is no filter and the grid is the one-click row of today.
    await expect(page.locator('#ns-machine-filter')).toHaveCount(0);
  });

  // The Project Folder input is on the first screen at 1280x720 with four machines.
  test('at 1280x720 with 4 machines the Project Folder input needs no scrolling', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await stubModalApis(page, { machines: 4 });
    await openCTM(page);
    await openDialog(page);
    await waitForCrowdedDialog(page, 5);

    const box = await page.evaluate(() => {
      const r = document.querySelector('#ns-cwd').getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
    });
    const m = await measureDialog(page);
    expect(box.top).toBeGreaterThanOrEqual(m.topbar.bottom);
    expect(box.bottom).toBeLessThanOrEqual(m.viewport.height);
    expect(m.bodyScroll.scrollTop).toBe(0);
  });

  // An OPEN suggestion list is visible in full — the scrolling body must not clip it
  // out of sight. The list is absolutely positioned inside .ns-path-picker, so this is exactly the
  // case the scrollIntoView({block:'nearest'}) call exists for.
  test('an open folder suggestion list is fully visible in the scrolling body', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const projects = [];
    for (let i = 1; i <= 10; i += 1) {
      projects.push({ id: 'project-' + i, path: '/Users/example/ws/project-' + i, exists: true });
    }
    await stubModalApis(page, { machines: 6, projects });
    await openCTM(page);
    await openDialog(page);
    await waitForCrowdedDialog(page, 5);

    const cwdInput = page.locator('#ns-cwd');
    await cwdInput.click();
    const suggestions = page.locator('#ns-path-suggestions');
    await expect(suggestions).toBeVisible();
    await expect(suggestions.locator('.ns-path-option').first()).toBeVisible();
    await expect.poll(() => suggestions.locator('.ns-path-option').count()).toBeGreaterThan(3);

    const box = await page.evaluate(() => {
      const menu = document.querySelector('#ns-path-suggestions');
      const r = menu.getBoundingClientRect();
      const bar = document.querySelector('#topbar').getBoundingClientRect();
      const body = document.querySelector('#new-session-modal .ns-body');
      return {
        top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height),
        topbarBottom: Math.round(bar.bottom), viewportHeight: window.innerHeight,
        bodyBottom: Math.round(body.getBoundingClientRect().bottom),
        options: menu.querySelectorAll('.ns-path-option').length,
      };
    });
    console.log(`[new-session-modal-fit] suggestions ${JSON.stringify(box)}`);
    // In full: neither end of the open list is outside the visible area, and every option the list
    // holds is inside the menu's own box (nothing is clipped by the body's overflow).
    expect(box.top).toBeGreaterThanOrEqual(box.topbarBottom);
    expect(box.bottom).toBeLessThanOrEqual(box.viewportHeight);
    expect(box.bottom).toBeLessThanOrEqual(box.bodyBottom);
    expect(box.options).toBeGreaterThan(3);
  });
});
