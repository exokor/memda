// @ts-check
// Session-rename mirroring: the
// client-side half of the title-mirror surfacing. A brand-new WS dispatch type would move
// the checked-in ws-client-live-golden census, which cannot land under this repo's
// isolated-commit rule without --no-verify — so the mirror rides the EXISTING 'sessions'
// list broadcast instead: server.js's _sessionPayload now carries `titleMirror` on every
// row, and onSessionsList's per-row merge (which already reconciles label/title straight
// from the row) calls _applyTitleMirrorFromSessionRow for the toast gate.
// Exercised by driving `onSessionsList({type:'sessions', sessions:[...]})` directly in the
// page (no real WS round-trip needed — the server-side wiring that stashes titleMirror onto
// the live session object and re-broadcasts is covered by the source-contract tests in
// tests-integration/session-title-mirror-outbound.test.js).
const { test, expect } = require('@playwright/test');
const { randomUUID } = require('crypto');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function fakeSessionRow(ctmId, title, titleMirror) {
  return {
    id: ctmId,
    type: 'pty',
    label: title,
    title,
    aiTitle: title,
    displayTitle: title,
    userRenamed: true,
    // 'exited' routes _ensureTerminalSessionClientShape through the cheap DOM-stub path
    // (_createTerminalStub) instead of spinning up a real xterm.js terminal.
    liveStatus: 'exited',
    cmd: 'codex',
    cwd: '',
    pid: 0,
    createdAt: Date.now(),
    titleMirror,
  };
}

async function pushSessionsList(page, row) {
  return page.evaluate(async (row) => {
    await window.onSessionsList(
      { type: 'sessions', restoring: false, sessions: [row] },
      { skipStreamStatusRefresh: true },
    );
  }, row);
}

test.describe('Session rename mirror surfaced via the sessions list', () => {
  test('unsupported and mirrored titleMirror states render nothing', async ({ page }) => {
    await openCTM(page);
    const ctmId = randomUUID();

    const toastCountBefore = await page.locator('#toast-container .toast').count();

    let seq = 0;
    for (const state of ['unsupported', 'mirrored']) {
      seq += 1;
      await pushSessionsList(page, fakeSessionRow(ctmId, 'Old Name', {
        state, error: '', value: '', at: `2026-05-01T12:00:0${seq}.000Z`,
      }));

      const toastCountAfter = await page.locator('#toast-container .toast').count();
      expect(toastCountAfter).toBe(toastCountBefore);
    }
  });

  test('a failed titleMirror already persisted before this page load never resurfaces, only a NEW transition toasts', async ({ page }) => {
    await openCTM(page);
    const ctmId = randomUUID();
    const persistedFailed = fakeSessionRow(ctmId, 'Old Name', {
      state: 'failed', error: 'agent rejected the name', value: '', at: '2026-05-01T12:00:01.000Z',
    });
    const toastLocator = page.locator(`#toast-container .toast[data-toast-key="rename-mirror-failed:${ctmId}"]`);

    // The FIRST sessions-list message this page ever sees for this session already carries
    // a `failed` mirror from a PRIOR page session (e.g. the user reloaded after the failure
    // was already shown once). This must NOT re-toast — only the memo is seeded.
    await pushSessionsList(page, persistedFailed);
    await expect(toastLocator).toHaveCount(0);

    // The SAME titleMirror.at arriving again on a later list broadcast (e.g. the next
    // debounced tick) still must not toast — no transition happened.
    await pushSessionsList(page, persistedFailed);
    await expect(toastLocator).toHaveCount(0);

    // A LATER list carrying a NEW `at` with state still 'failed' (a genuinely new mirror
    // attempt made DURING this page session) must toast exactly once.
    await pushSessionsList(page, fakeSessionRow(ctmId, 'Old Name', {
      state: 'failed', error: 'agent rejected the name', value: '', at: '2026-05-01T12:00:02.000Z',
    }));
    await expect(toastLocator).toHaveCount(1);
    await expect(toastLocator).toContainText("CTM saved the name, but the coding agent didn't take it");
    await expect(toastLocator).toContainText('agent rejected the name');

    // That SAME new `at` arriving again must not add a second toast element.
    await pushSessionsList(page, fakeSessionRow(ctmId, 'Old Name', {
      state: 'failed', error: 'agent rejected the name', value: '', at: '2026-05-01T12:00:02.000Z',
    }));
    await expect(toastLocator).toHaveCount(1);
  });

  test('the sessions-list merge reconciles the label from the row', async ({ page }) => {
    await openCTM(page);
    const ctmId = randomUUID();

    await pushSessionsList(page, fakeSessionRow(ctmId, 'Old Name', null));
    await pushSessionsList(page, fakeSessionRow(ctmId, 'Reconciled Name', {
      state: 'unsupported', error: '', value: '', at: '2026-05-01T12:00:01.000Z',
    }));

    const result = await page.evaluate((ctmId) => {
      const s = state.sessions.get(ctmId);
      return { title: s?.meta?.title, displayTitle: s?.meta?.displayTitle };
    }, ctmId);

    expect(result.title).toBe('Reconciled Name');
    expect(result.displayTitle).toBe('Reconciled Name');
  });
});
