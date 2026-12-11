// @ts-check
// The Queue Builder list
// reorders through the shared Pointer Events primitive (public/js/list-reorder-drag.js), not
// HTML5 drag and drop. The cases below pin the three observed defects:
//   renderQpItems() rewrites #qp-items-list.innerHTML (it also runs on WS queue-state syncs),
//       which destroyed the native drag source mid-drag. Case 4 renders mid-drag.
//   Only a .qp-item row accepted dragover, so the padding, the 3px gaps and the empty area
//       under the last row refused the drop. Case 2 drops into that empty area.
//   The old splice(QP_R) put a downward move one slot late: in [A,B,C] the indicator
//       promised B,A,C for "A above C" but the list became B,C,A. Case 1.
// Also requires no leftover indicator/class after every drop (case 7).
'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const ROW = '#qp-items-list .qp-item';
// The outcome is read from the model, not from the DOM: renderQpItems() rebuilds every row, so a
// DOM-position read would only prove the render, never the reorder that preceded it.
const titlesNow = (page) => page.evaluate(() => qpItems.map((item) => item.title));

async function rowBox(page, index) {
  const box = await page.locator(ROW).nth(index).boundingBox();
  if (!box) throw new Error(`queue row ${index} is not laid out`);
  return box;
}

// Seed three pending inline items and show the panel WITHOUT the draft loader. With no session
// selected, loadQpDraftForSession() is a no-op and syncQpItemsFromQueueState() bails on a null
// qpCurrentSession, so nothing else can rewrite qpItems underneath the drag.
async function openQueueWith(page, titles) {
  await openCTM(page);
  await page.evaluate((labels) => {
    const panel = document.getElementById('queue-panel');
    panel.style.display = 'flex';
    document.getElementById('queue-panel-resize').style.display = 'block';
    window.saveQpDraft = () => Promise.resolve();
    qpCurrentSession = null;
    qpDraftLoading = false;
    qpDraftLoadError = '';
    qpEditingIdx = -1;
    qpItems = labels.map((label) => ({
      id: qpCreateItemId(),
      type: 'inline',
      promptId: null,
      title: label,
      text: label,
      status: 'pending',
      statusUpdatedAt: Date.now(),
      images: [],
    }));
    renderQpItems();
  }, titles);
  await expect(page.locator(ROW)).toHaveCount(titles.length);
}

// A real-mouse gesture on the row body. The pointer-event controller arms on pointerdown and
// activates only after 4px of travel, so the first move is the activation path and the
// second is the measured target Y. X never changes: the slot is Y-only.
async function pressRow(page, index) {
  const box = await rowBox(page, index);
  const x = Math.round(box.x + 60); // the row body, left of the trailing action buttons
  const y = Math.round(box.y + box.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  return { x, y, box };
}

async function dragRowTo(page, index, targetY) {
  const start = await pressRow(page, index);
  await page.mouse.move(start.x, start.y + 12, { steps: 2 });
  await page.mouse.move(start.x, Math.round(targetY), { steps: 3 });
  return start;
}

async function expectNoDragLeftovers(page) {
  await expect(page.locator('.reorder-drop-indicator')).toHaveCount(0);
  await expect(page.locator('.reorder-dragging')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.classList.contains('reorder-active'))).toBe(false);
}

const dragState = (page) => page.evaluate(() => ({
  active: document.documentElement.classList.contains('reorder-active'),
  dragging: document.querySelector('.reorder-dragging')?.getAttribute('data-qp-id') || null,
  indicators: document.querySelectorAll('.reorder-drop-indicator').length,
}));

test.describe('Queue Builder reorder', () => {
  // (1) [A,B,C], A dropped on the upper half of C -> B,A,C (the old splice gave B,C,A).
  test('dropping A on the upper half of C lands A immediately before C', async ({ page }) => {
    await openQueueWith(page, ['A', 'B', 'C']);
    const c = await rowBox(page, 2);
    await dragRowTo(page, 0, c.y + 2);
    await page.mouse.up();
    await expect.poll(() => titlesNow(page)).toEqual(['B', 'A', 'C']);
    await expectNoDragLeftovers(page);
  });

  // (2) the empty area under the last row accepts the drop -> B,C,A.
  test('dropping A into the empty area below the last row appends it', async ({ page }) => {
    await openQueueWith(page, ['A', 'B', 'C']);
    const list = await page.locator('#qp-items-list').boundingBox();
    const c = await rowBox(page, 2);
    expect(list.y + list.height - (c.y + c.height)).toBeGreaterThan(20); // the empty area exists
    await dragRowTo(page, 0, (c.y + c.height + list.y + list.height) / 2);
    await page.mouse.up();
    await expect.poll(() => titlesNow(page)).toEqual(['B', 'C', 'A']);
    await expectNoDragLeftovers(page);
  });

  // (3) The same edge semantics upwards: C on A's upper half -> C,A,B.
  test('dropping C on the upper half of A moves it to the front', async ({ page }) => {
    await openQueueWith(page, ['A', 'B', 'C']);
    const a = await rowBox(page, 0);
    await dragRowTo(page, 2, a.y + 2);
    await page.mouse.up();
    await expect.poll(() => titlesNow(page)).toEqual(['C', 'A', 'B']);
    await expectNoDragLeftovers(page);
  });

  // (4) renderQpItems() replaces every row mid-drag (what a WS queue-state sync does). The
  // controller holds the item KEY, so the drop still lands on the live rows.
  test('a renderQpItems() mid-drag keeps the drag and commits B,A,C', async ({ page }) => {
    await openQueueWith(page, ['A', 'B', 'C']);
    const c = await rowBox(page, 2);
    const start = await dragRowTo(page, 0, c.y + 2);
    expect.soft(await dragState(page), 'live drag before the mid-drag render').toEqual({
      active: true, dragging: await page.evaluate(() => qpItems[0].id), indicators: 1,
    });
    const replaced = await page.evaluate(() => {
      const before = document.querySelector('#qp-items-list .qp-item');
      renderQpItems();
      return before !== document.querySelector('#qp-items-list .qp-item');
    });
    expect(replaced).toBe(true); // the drag source really was replaced, not reused
    expect.soft(await dragState(page), 'live drag after the source row was replaced').toEqual({
      active: true, dragging: await page.evaluate(() => qpItems[0].id), indicators: 1,
    });
    await page.mouse.move(start.x, Math.round(c.y + 2), { steps: 2 });
    await page.mouse.up();
    await expect.poll(() => titlesNow(page)).toEqual(['B', 'A', 'C']);
    await expectNoDragLeftovers(page);
  });

  // (5) the hit test is Y-only, so leaving the panel sideways never loses the drag.
  test('a sideways drift out of the panel at C\'s Y still commits B,A,C', async ({ page }) => {
    await openQueueWith(page, ['A', 'B', 'C']);
    const panel = await page.locator('#queue-panel').boundingBox();
    const viewport = page.viewportSize();
    // "200px right of the panel" is off-screen here (the panel is the right-most column), so drift
    // right while there is room and otherwise 200px to its left: either way the pointer is well
    // outside the list at C's Y.
    const driftX = panel.x + panel.width + 200 <= viewport.width - 4
      ? Math.round(panel.x + panel.width + 200)
      : Math.round(Math.max(8, panel.x - 200));
    const c = await rowBox(page, 2);
    const start = await dragRowTo(page, 0, c.y + 2);
    await page.mouse.move(driftX, Math.round(c.y + 2), { steps: 3 });
    await page.mouse.up();
    await expect.poll(() => titlesNow(page)).toEqual(['B', 'A', 'C']);
    await expectNoDragLeftovers(page);
    expect(start.x).not.toBe(driftX);
  });

  // (6) a press and release under the 4px activation threshold is a click, not a drag.
  test('a press and release on a row without moving does not reorder', async ({ page }) => {
    await openQueueWith(page, ['A', 'B', 'C']);
    await pressRow(page, 0);
    await page.mouse.up(); // pointerup is handled synchronously inside this dispatched event: the causal barrier
    expect(await titlesNow(page)).toEqual(['A', 'B', 'C']);
    await expectNoDragLeftovers(page);
  });
});
