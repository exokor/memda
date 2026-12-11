// @ts-nocheck
'use strict';

// Delete Worktree
// progress and honest Cancel. Fixtures worktreesPayload/jsonResponse copied verbatim from
// worktree-refresh.spec.js.
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function worktreesPayload(behind, opts = {}) {
  const isBehind = behind > 0;
  const active = opts.active === true;
  const activeSyncEligible = opts.activeSyncEligible === true;
  const mainRemote = {
    branch: 'main',
    remote: 'origin/main',
    ahead: 0,
    behind: 0,
    state: 'synced',
    summary: 'main is synced with origin/main',
  };
  return {
    cwd: '/tmp/ctm-worktree-refresh',
    mainRemote,
    counts: {
      total: 2,
      ghost: 0,
      ahead: 0,
      behind: isBehind ? 1 : 0,
      diverged: 0,
      dirty: 0,
      clean: isBehind ? 0 : 1,
      detached: 0,
      active: active ? 1 : 0,
      readyToFinish: 0,
      safeCleanup: isBehind ? 0 : 1,
      nonCanonical: 0,
      mainIssue: 0,
      needsAction: isBehind ? 1 : 0,
    },
    worktrees: [
      {
        path: '/tmp/ctm-worktree-refresh',
        branch: 'main',
        worktreeName: 'tools',
        isMain: true,
        state: 'primary',
        isCanonical: true,
        isGhost: false,
        mainRemote,
        summary: 'Primary worktree',
      },
      {
        path: '/tmp/ctm-worktree-refresh/.claude/worktrees/feature-a',
        branch: 'feature-a',
        worktreeName: 'feature-a',
        isMain: false,
        state: isBehind ? 'behind' : 'clean',
        isCanonical: true,
        isGhost: false,
        ahead: 0,
        behind,
        dirtyFiles: 0,
        unmergedCommits: 0,
        safeCleanup: !isBehind,
        lastActivity: '2026-04-29T12:00:00.000Z',
        lastActivityRel: '1m ago',
        mainRemote,
        summary: isBehind ? '1 behind - sync from main' : 'Clean - synced with main',
        sessionId: active ? 'session-active-feature-a' : undefined,
        sessionLabel: active ? 'active feature session' : undefined,
        sessionStatus: active ? (activeSyncEligible ? 'idle' : 'running') : undefined,
        activeSyncEligible: active ? activeSyncEligible : undefined,
        activeSyncBlockReason: active && !activeSyncEligible ? 'Wait for the active session to become idle before syncing from main.' : undefined,
        recommendedAction: active
          ? activeSyncEligible
            ? { kind: 'sync_active_idle', label: 'Sync while idle', tone: 'warning', reason: 'Active session is idle and tracked files are clean; sync can proceed with confirmation.' }
            : { kind: 'open_session', label: 'Open session', tone: 'info', reason: 'Active session is using this worktree: active feature session' }
          : isBehind
          ? { kind: 'sync_branch', label: 'Sync', tone: 'warning', reason: 'Branch is behind main.' }
          : { kind: 'cleanup', label: 'Clean up', tone: 'neutral', reason: 'No unmerged commits or dirty files.' },
      },
    ],
  };
}

function jsonResponse(payload) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  };
}


// --- The delete reports elapsed time while it runs, and a
// Cancel only closes the dialog -- the request keeps running and its outcome reaches the owner
// as a toast. Every request below is held open by the route and released by the test, so the
// reads happen while the request is genuinely in flight (no fixed waits).
const WT_DELETE_CANCEL = '#wt-delete-modal .btn-row .btn:not(#wt-delete-btn)';

async function openDeleteModalForFeatureA(page) {
  const body = page.locator('#worktrees-body');
  await expect(body).toContainText('Clean - synced with main');
  await body.getByRole('button', { name: 'Clean up' }).click();
  const modal = page.locator('#wt-delete-modal');
  await expect(modal).toBeVisible();
  return modal;
}

test.describe('delete progress and honest Cancel', () => {
  test('the Delete button ticks elapsed seconds while the request is in flight', async ({ page }) => {
    const deletes = [];
    let heldDelete = null;
    await page.route('**/api/worktrees?**', async (route) => {
      await route.fulfill(jsonResponse(worktreesPayload(0)));
    });
    await page.route('**/api/worktrees/*', async (route) => {
      if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
      deletes.push(route.request().url());
      heldDelete = route;
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));
    const modal = await openDeleteModalForFeatureA(page);

    const btn = page.locator('#wt-delete-btn');
    await btn.click();
    await expect(btn).toHaveText('Deleting…');
    // A loaded host can skip a whole second between 1 s ticks,
    // so assert the elapsed format from 3 s on and that the count advances, not an exact value.
    const elapsed = async () => Number(((await btn.textContent()) || '').match(/^Deleting… (\d+) s$/)?.[1] || 0);
    await expect(btn).toHaveText(/^Deleting… ([3-9]|\d{2,}) s$/);
    const first = await elapsed();
    await expect.poll(elapsed).toBeGreaterThan(first);

    // One request, and no AbortController behind it.
    expect(deletes.length).toBe(1);

    expect(heldDelete).not.toBeNull();
    await heldDelete.fulfill(jsonResponse({ ok: true, branchDeleted: true }));
    await expect(modal).toBeHidden();
    await expect(page.locator('#toast-container .toast-msg').filter({ hasText: 'Deleted worktree: feature-a' })).toHaveCount(1);
    // The ticking interval is cleared on settle: a static 'Delete' label stays put.
    await expect(btn).toHaveText('Delete');
  });

  test('Cancel says the delete continues, closes the modal, and a later success still toasts + reloads', async ({ page }) => {
    let listCalls = 0;
    const deletes = [];
    let heldDelete = null;
    await page.route('**/api/worktrees?**', async (route) => {
      listCalls += 1;
      await route.fulfill(jsonResponse(worktreesPayload(0)));
    });
    await page.route('**/api/worktrees/*', async (route) => {
      if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
      deletes.push(route.request().url());
      heldDelete = route;
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));
    const modal = await openDeleteModalForFeatureA(page);

    const listCallsBefore = listCalls;
    await page.click('#wt-delete-btn');
    const cancel = page.locator(WT_DELETE_CANCEL);
    await expect(cancel).toHaveText('Close — delete continues');

    await cancel.click();
    await expect(modal).toBeHidden();
    // Still just one request: Cancel does not abort and does not re-issue.
    expect(deletes.length).toBe(1);

    expect(heldDelete).not.toBeNull();
    await heldDelete.fulfill(jsonResponse({ ok: true, branchDeleted: true }));
    await expect(page.locator('#toast-container .toast-msg').filter({ hasText: 'Deleted worktree: feature-a' })).toHaveCount(1);
    await expect.poll(() => listCalls).toBeGreaterThan(listCallsBefore);
  });

  test('a detached failure is reported as a toast carrying the server message', async ({ page }) => {
    const deletes = [];
    let heldDelete = null;
    await page.route('**/api/worktrees?**', async (route) => {
      await route.fulfill(jsonResponse(worktreesPayload(0)));
    });
    await page.route('**/api/worktrees/*', async (route) => {
      if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
      deletes.push(route.request().url());
      heldDelete = route;
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));
    const modal = await openDeleteModalForFeatureA(page);

    await page.click('#wt-delete-btn');
    await page.locator(WT_DELETE_CANCEL).click();
    await expect(modal).toBeHidden();

    expect(heldDelete).not.toBeNull();
    await heldDelete.fulfill({
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'boom', code: 'WORKTREE_INVENTORY_FAILED' }),
    });

    const toastMsg = page.locator('#toast-container .toast-msg').filter({ hasText: 'Delete failed:' });
    await expect(toastMsg).toHaveCount(1);
    await expect(toastMsg).toContainText('boom');
    expect(deletes.length).toBe(1);
    // The hidden dialog never renders the failure inline and never closes a visible modal.
    await expect(page.locator('#wt-delete-err')).toHaveText('');
  });

  test('a detached unmerged-commits block asks the owner to open Delete again', async ({ page }) => {
    let heldDelete = null;
    await page.route('**/api/worktrees?**', async (route) => {
      await route.fulfill(jsonResponse(worktreesPayload(0)));
    });
    await page.route('**/api/worktrees/*', async (route) => {
      if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
      heldDelete = route;
    });

    await openCTM(page);
    await page.evaluate(() => navTo('worktrees'));
    const modal = await openDeleteModalForFeatureA(page);

    await page.click('#wt-delete-btn');
    await page.locator(WT_DELETE_CANCEL).click();
    await expect(modal).toBeHidden();

    expect(heldDelete).not.toBeNull();
    await heldDelete.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ blocked: true, unmergedCommits: 2, commitList: [{ sha: 'abc1234', subject: 'wip' }] }),
    });

    const toastMsg = page.locator('#toast-container .toast-msg')
      .filter({ hasText: 'Delete not done: feature-a has unmerged commits. Open Delete again to confirm.' });
    await expect(toastMsg).toHaveCount(1);
    // The guard is not rendered into the closed dialog; the row is still listed.
    await expect(page.locator('#wt-delete-unmerged')).toBeHidden();
  });
});
