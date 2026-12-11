// @ts-check
// The browser proofs for the
// worker sidebar's "N done" fold -- a mixed group shows its still-working rows plus ONE collapsed
// "N done" sub-toggle, a failed finished worker stays in sight while its done sibling folds, and
// opening the sub-toggle reveals the folded rows.
//
// Split out of sidebar-worker-nesting.spec.js to keep both files under
// file-size-lint's 1500-line cap; the sidebar fixtures both files need (revealSessionsSidebar,
// seedCodexLeadWorkers, expandWorkerGroupFolds) live in the sibling sidebar-worker-fold-helper.js,
// the same shared-module convention as mobile-session-header-fit.helpers.js.
//
// Like its former file this is a render spec: it runs against a real /ctm-dev instance (real DOM, real
// CSS cascade for .session-item.worker/.nested and the .worker-done-fold sub-toggle).
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { revealSessionsSidebar, seedCodexLeadWorkers } = require('./sidebar-worker-fold-helper');
installRenderIsolation(test);

test.describe('sidebar worker done-fold', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  // The mixed-status
  // fixture -- one worker still working, one finished (terminal, non-failed).
  function seedMixedWorkers(page, { idPrefix }) {
    return page.evaluate(({ idPrefix }) => {
      const now = Date.now();
      const area = document.getElementById('terminal-area');
      const parentId = idPrefix + '-parent';
      const workingId = idPrefix + '-working';
      const doneId = idPrefix + '-done';
      function addSession(id, meta) {
        const container = document.createElement('div');
        container.id = 'term-' + id;
        container.className = 'term-container';
        area.appendChild(container);
        state.sessions.set(id, {
          id, _id: id,
          meta: { id, createdAt: now, lastActivity: now, lastPtyActivity: now, ...meta },
          container,
          writer: { queue: '', followMode: true, _userScrollLocked: false },
        });
      }
      addSession(parentId, { label: 'Mixed campaign', cmd: 'claude', agentType: 'claude' });
      addSession(workingId, { label: 'Still running', cmd: 'claude', agentType: 'claude', agentRole: 'worker', parentAgentSessionId: parentId });
      // The idle bucket reads the row's real status chip: an idle row is NOT "working". Give the
      // live sibling an unambiguous running verdict so the label test is about the fold, not staleness.
      state.sessions.get(workingId)._statusRow = { status: 'running', verdictAt: now, receivedAt: now };
      state._lastStatusFrameAt = now;
      addSession(doneId, { label: 'Finished task', cmd: 'claude', agentType: 'claude', agentRole: 'worker', parentAgentSessionId: parentId, workerTerminal: true });
      state.sessions.get(doneId)._exited = true;
      // Expand the group explicitly (never persisted -- no savePref, so no cross-test leak).
      state.workerExpandedParents = { ...(state.workerExpandedParents || {}), [parentId]: true };
      state.tabOrder = [parentId, workingId, doneId];
      state.activeTab = parentId;
      renderSessionList(true);
      renderTabs(true);
      return { parentId, workingId, doneId };
    }, { idPrefix });
  }

  test('a mixed group shows the working row plus one collapsed "N done" sub-toggle; opening it reveals the folded row', async ({ page }) => {
    const { parentId, workingId, doneId } = await seedMixedWorkers(page, { idPrefix: 'wp4a' });
    await revealSessionsSidebar(page);

    const toggle = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toContainText('2 workers · 1 working · 1 done');
    // The working row is a shown row; the finished sibling is folded, not rendered.
    await expect(page.locator(`#session-list .session-item[data-session-id="${workingId}"]`)).toBeVisible();
    await expect(page.locator(`#session-list .session-item[data-session-id="${doneId}"]`)).toHaveCount(0);

    const doneFold = page.locator(`#session-list .worker-done-fold[data-parent-id="done:${parentId}"]`);
    await expect(doneFold).toBeVisible();
    await expect(doneFold).toHaveAttribute('aria-expanded', 'false');
    await expect(doneFold).toContainText('1 done');

    await doneFold.click();
    await expect(doneFold).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator(`#session-list .session-item[data-session-id="${doneId}"]`)).toBeVisible();
  });

  test('a failed finished worker stays visible while its done sibling folds', async ({ page }) => {
    const { parentId, workerAId, workerBId } = await seedCodexLeadWorkers(page, { idPrefix: 'wp4b', terminal: true, failed: true });
    await page.evaluate(({ parentId }) => { state.workerExpandedParents = { ...(state.workerExpandedParents || {}), [parentId]: true }; renderSessionList(true); }, { parentId });
    await revealSessionsSidebar(page);

    const toggle = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toContainText('1 done');
    await expect(toggle).toContainText('1 failed');
    // "failures stay in sight" -- the failed worker row renders; only the done sibling folds.
    await expect(page.locator(`#session-list .session-item[data-session-id="${workerAId}"]`)).toBeVisible();
    await expect(page.locator(`#session-list .session-item[data-session-id="${workerBId}"]`)).toHaveCount(0);

    const doneFold = page.locator(`#session-list .worker-done-fold[data-parent-id="done:${parentId}"]`);
    await expect(doneFold).toContainText('1 done');
    await doneFold.click();
    await expect(page.locator(`#session-list .session-item[data-session-id="${workerBId}"]`)).toBeVisible();
  });
});
