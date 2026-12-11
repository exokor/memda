'use strict';

/** Parks the reader the way a user does -- a scrollbar DRAG: pointerdown on the scroller's document, the move, pointerup.
 *  A scroll no input can account for is a LAYOUT MOVE (public/js/history-scroller.js) and is restored, so a
 *  raw script write of scrollTop is undone; a held pointer makes the input budget unlimited
 *  (installInputBudget), and the release grace keeps it unlimited past the pointerup. */
async function parkReaderAsDrag(page, sid, rows) {
  await page.evaluate(async ({ id, rowCount }) => {
    const c = window.TerminalHistoryViewport.get(id);
    const doc = c.scrollEl.ownerDocument;
    const pointer = (type) => doc.dispatchEvent(new PointerEvent(type, { bubbles: true }));
    // The scroll listener is armed BEFORE the write, and two animation frames are the fallback bound -- the scroll
    // event is dispatched before the frame's animation callbacks, so the park can neither be classified mid-flight nor hang.
    const scrolled = new Promise((resolve) => {
      c.scrollEl.addEventListener('scroll', resolve, { once: true });
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
    pointer('pointerdown');
    c.scrollEl.scrollTop = rowCount * c.rowHeight;
    await scrolled;
    pointer('pointerup');
  }, { id: sid, rowCount: rows });
}

module.exports = { parkReaderAsDrag };
