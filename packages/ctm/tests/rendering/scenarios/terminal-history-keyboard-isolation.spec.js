'use strict';

// The entry gate
// here is COVERAGE, not a proxy (`_archivedRows > 0`, `Number.isFinite(_seamExactRow0)`): a
// located seam is not coverage, and `Number.isFinite(0)` is exactly the value that empties
// what `_enterInner` computes (`min(bounds.lastRow, _seamExactRow0 - 1) < bounds.firstRow`
// => refusal `no-history`, public/js/terminal-history-viewport.js:1058, `lastError` null).
// Wait for the coverage state itself, through the product's own helpers.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  switchTab,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.beforeEach(async ({ page }) => { await openCTM(page); });

test('PageDown in history does not scroll the covered live terminal', async ({ page }) => {
  const script = [
    "for (let i = 0; i < 2400; i += 1) process.stdout.write('LIVE_ROW_' + i + '\\r\\n');",
    "process.stdout.write('HISTORY_KEY_READY\\r\\n');",
    'setInterval(() => {}, 60000);',
  ].join('\n');
  const sid = await createSession(page, 'node', ['-e', script], {
    cols: 120,
    rows: 30,
    readyText: 'HISTORY_KEY_READY',
  });

  // Root cause. The entry gate below waits for archive SEAM COVERAGE, and the state that
  // provides it is the state of an ATTACHED pane: the activation payload seeds the pane with the
  // server's mirror, whose oldest retained row is by contract the archive's newest row
  // (`seamRow = archiveNextAbsRow - 1`, lib/terminal-archive-topup.js:16-28), so the pane's own
  // top row is a mid-session row the archive still holds -- coverage is that whole prefix.
  //
  // `createSession` only waits for the server's `created` ack, so the PANE is still booting while
  // the fixture's 2,400-row burst arrives, and the pane instead STREAMS the burst from the
  // session's row 0. Two measured ways that ends with a live buffer anchored at row 0:
  //  (i) the client keeps up, so its buffer is rows 0..2400 and its top row IS row 0, or
  //  (ii) the client falls further behind than the state-sync scroll-out window
  //       (`DEFAULT_SCROLL_OUT_MAX = 400`, lib/state-sync/frame-emitter.js:44), `scrollOutRecovery`
  //       elides the missed rows into one `scrollbackElidedCount` marker row, and the buffer becomes
  //       `[head rows from its first frames][elision marker][newest rows]` -- still anchored at row 0
  //       (measured: `head:LIVE_ROW_0..`, `markers:[[237,"... 1721 rows elided ..."]]`, 682 of 2,401
  //       rows retained).
  // Either way the archive -- which starts at row 0 too -- covers nothing above the pane's top:
  // the content locate matches archive row 0, `resolveArchiveSeamBound` clamps to
  // `min(lastRow, -1) = -1`, `computeSeam` yields `totalRows 0`, and `enter()` refuses `no-history`.
  // That refusal is honest and NO re-run can move it (every forced locate re-reads the same buffer),
  // which is the 60 s hang this spec used to report as a bare `{ok:false}`.
  //
  // So reach the attached state through the product's own helpers instead of racing the boot:
  //  1. declare a restore depth no larger than the mirror the server already holds, so the
  //     activation payload is the MIRROR ITSELF -- `mirrorCoversBudget(requested, mirrorRows)`
  //     (lib/terminal-archive-topup.js:42) skips the archive top-up that would otherwise prepend
  //     rows back down to row 0; and
  //  2. re-open the app (`openCTM`) and re-activate the pane (`switchTab`, the movement
  //     `validateSnapshotRestore` drives), which `term.clear()`s and re-writes that payload -- the
  //     reload is what makes the pane's FIRST attach in this page load carry the small depth.
  // Same requirement, no weakened coverage, no raised timeout, no sleep.
  await page.evaluate((id) => {
    // 300 is `MIRROR_BACKGROUND_ROWS`, the floor of what the mirror retains
    // (lib/terminal-archive-topup.js:40), so this is below the mirror by construction.
    // A missing helper must fail loudly: skipping it silently restores the boot race.
    if (typeof setSessionSnapshotScrollbackRows !== 'function') {
      throw new Error('setSessionSnapshotScrollbackRows (public/js/terminal/runtime-02.js) is not a page global');
    }
    setSessionSnapshotScrollbackRows(id, 300);
  }, sid);
  // Re-open the app so the pane's FIRST attach in this page load carries that depth. The depth a
  // payload is composed with is the one recorded at attach (`session._snapshotScrollbackRows`,
  // lib/terminal-attach-geometry.js:100,546,808), so re-attaching an already-attached pane keeps
  // using the depth its first attach recorded -- which is why the payload kept being topped up
  // back down to row 0 (measured: `archiveRow0: 0`, top rows `LIVE_ROW_0..`, `bounds.lastRow 2058`).
  await openCTM(page);
  await switchTab(page, sid);

  // Wait for the exact state `enter()` requires, read through the product's own
  // helpers -- not for a proxy (rows > 0, or a finite seam) that a mid-replay snapshot can
  // satisfy while the entry still refuses `no-history`. This performs the same reads and the
  // same seam math `enter()`/`_enterInner` perform (viewport.js:946-984, 1039-1058).
  // Diagnostic (kept): every poll result is retained so a stuck precondition reports the
  // state it was stuck in -- the `toMatchObject` diff alone shows only `ok`. `diag` carries the
  // identity/coverage inputs the refusal depends on (`session._archiveRow0`, the live buffer's
  // top rows, the located seam, the archive bounds).
  const attempts = [];
  const enterable = async () => {
    const result = await page.evaluate(async (id) => {
      const controller = window.TerminalHistoryViewport.get(id);
      if (!controller) return { ok: false, why: 'no-controller' };
      const diag = {};
      try {
        const session = window._ctmState.sessions.get(id);
        const buf = session && session.term && session.term.buffer && session.term.buffer.normal;
        diag.archiveRow0 = session && session._archiveRow0;
        if (buf) {
          diag.liveBaseY = buf.baseY;
          diag.liveLen = buf.length;
          diag.liveTop = [0, 1, 2].map((i) => {
            const l = buf.getLine(i);
            return l ? l.translateToString(true) : null;
          });
        }
      } catch (e) { diag.liveErr = String(e && e.message || e); }
      const readCoverage = () => {
        const bound = window.TerminalHistoryIdentity.resolveArchiveSeamBound(controller, controller.bounds, false);
        if (!bound || bound.refuse) return { why: 'seam-unlocated' };
        const seam = window.TerminalHistoryViewport.computeSeam({
          archiveFirstRow: controller.bounds && controller.bounds.firstRow,
          archiveLastRow: bound.archiveLastRow,
          liveScrollbackRows: 0,
          mirrorRows: 0,
        });
        const covers = !!seam && seam.totalRows > 0;
        return {
          ok: covers,
          why: covers ? null : (seam ? 'no-coverage' : 'seam-null'),
          archiveLastRow: bound.archiveLastRow,
          totalRows: seam && seam.totalRows,
        };
      };
      try {
        await controller.refreshBounds(); // enter()'s own bounds probe (viewport.js:946)
      } catch (err) {
        return { ...diag, ok: false, why: 'bounds-probe-failed: ' + (err && err.message || err) }; // HANDLE: transient probe failure -- the poll retries; a permanent one surfaces as the poll's received value
      }
      const archivedRows = Number(controller._archivedRows) || 0;
      const snapshot = () => ({
        ...diag,
        archivedRows,
        seamExactRow0: controller._seamExactRow0,
        seamLocated: controller._seamLocated,
        source: controller.source,
        seamProofRow0: controller.seamProof && controller.seamProof.row0,
        bounds: controller.bounds,
        pages: Array.from(controller.pages.keys()),
      });
      if (!(archivedRows > 0)) return { ...snapshot(), ok: false, why: 'no-archive-rows' };
      // Already enterable? Then take no action at all -- the entry that follows is the ONLY
      // write this spec makes. Otherwise run the product's own single forced locate
      // (viewport.js:962-969) and re-read: that is the same call the crossing gesture makes,
      // and it is what turns a located-but-empty identity into coverage as the session's
      // output lands, instead of freezing on a stale `_seamExactRow0`.
      let coverage = readCoverage();
      if (!coverage.ok) {
        if (controller.prefetchNewestPage(true)) await controller._prefetchPromise;
        coverage = readCoverage();
      }
      return { ...snapshot(), ...coverage };
    }, sid);
    attempts.push(result);
    return result;
  };
  try {
    await expect.poll(enterable, {
      message: 'the archive must cover at least one row above the live buffer top before entering',
    }).toMatchObject({ ok: true });
  } catch (err) {
    // `toMatchObject` prints only the `ok` diff, which is exactly the information a stuck
    // precondition needs most. Re-throw with the last received JSON and the poll's `why`
    // histogram attached, so a future failure reports the state it was stuck in.
    const whyCounts = {};
    for (const r of attempts) {
      const key = r && r.ok ? 'ok' : (r && r.why) || 'null';
      whyCounts[key] = (whyCounts[key] || 0) + 1;
    }
    err.message += `\npolls=${attempts.length} whys=${JSON.stringify(whyCounts)}`
      + `\nlast=${JSON.stringify(attempts[attempts.length - 1])}`;
    throw err;
  }

  const initial = await page.evaluate(async (id) => {
    const session = window._ctmState.sessions.get(id);
    session.term.scrollToTop();
    session.writer.followMode = false;
    session.writer._userScrollLocked = true;
    const controller = window.TerminalHistoryViewport.get(id);
    const entered = await window.TerminalHistoryViewport.enter(id, 'keyboard-isolation');
    return {
      entered,
      baseY: session.term.buffer.active.baseY,
      lastError: controller.lastError,
      lastRefusal: controller.lastRefusal,
    };
  }, sid);
  expect(initial.entered, JSON.stringify({ lastError: initial.lastError, lastRefusal: initial.lastRefusal })).toBe(true);
  expect(initial.baseY).toBeGreaterThan(0);
  await expect(page.locator('.ctm-history-overlay')).toHaveCount(1);

  const before = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const controller = window.TerminalHistoryViewport.get(id);
    controller.scrollEl.scrollTop = 0;
    return {
      liveViewportY: session.term.buffer.active.viewportY,
      followMode: session.writer.followMode,
      userScrollLocked: session.writer._userScrollLocked,
      historyScrollTop: controller.scrollEl.scrollTop,
    };
  }, sid);

  await page.locator('.ctm-history-overlay').focus();
  await page.keyboard.press('PageDown');

  const after = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const controller = window.TerminalHistoryViewport.get(id);
    return {
      liveViewportY: session.term.buffer.active.viewportY,
      followMode: session.writer.followMode,
      userScrollLocked: session.writer._userScrollLocked,
      historyScrollTop: controller.scrollEl.scrollTop,
    };
  }, sid);
  expect(after.liveViewportY).toBe(before.liveViewportY);
  expect(after.followMode).toBe(before.followMode);
  expect(after.userScrollLocked).toBe(before.userScrollLocked);
  expect(after.historyScrollTop).toBeGreaterThan(before.historyScrollTop);
});
