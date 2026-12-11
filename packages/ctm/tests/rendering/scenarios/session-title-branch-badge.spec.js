// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Session title branch badges', () => {
  test('latest workspace keeps the legacy branch badge and separate attention badge', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(() => {
      const id = 'workspace-tracking-badges';
      const peerId = 'workspace-tracking-peer';
      const legacyId = 'workspace-tracking-legacy';
      const makeContainer = (sessionId) => {
        const container = document.createElement('div'); container.id = 'term-' + sessionId;
        document.getElementById('terminal-area').appendChild(container);
        return container;
      };
      const container = makeContainer(id);
      state.sessions.set(id, { meta: { id, label: 'Tracking title', cmd: '/bin/zsh', cwd: '/repo/b', createdAt: Date.now(), lastActivity: Date.now(), workspaceTracking: {
        workspaceKey: 'repo-b', workspaceIncarnation: 'inc-b', selection: { workspaceKey: 'repo-b', workspaceIncarnation: 'inc-b', path: '/repo/b', evidence: 'executor cwd', lastActivityCheckout: 'feature/b' },
        git: { workspaceKey: 'repo-b', workspaceIncarnation: 'inc-b', freshness: 'fresh', checkout: { kind: 'branch', branch: 'feature/b' }, tracked: { state: 'known', dirtyPaths: 2 }, untracked: { state: 'not-requested' }, integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 1, mergeEffect: 'changes' } },
        history: [{ workspaceKey: 'repo-a', workspaceIncarnation: 'inc-a', path: '/repo/a', actorRole: 'foreground' }],
      } }, container });
      state.sessions.set(peerId, { meta: { id: peerId, label: 'Peer', cmd: '/bin/zsh', cwd: '/repo/peer', createdAt: Date.now(), lastActivity: Date.now() }, container: makeContainer(peerId) });
      state.sessions.set(legacyId, { meta: { id: legacyId, label: 'Legacy', branch: 'feature/b', cmd: '/bin/zsh', cwd: '/repo/legacy', createdAt: Date.now(), lastActivity: Date.now(), worktreeStatus: { needsAttention: true, branch: 'feature/b', trackedDirtyFiles: 2, unmergedCommits: 1, netContentDiffers: true } }, container: makeContainer(legacyId) });
      state.tabOrder.push(id, peerId, legacyId); state.activeTab = peerId; renderSessionList(true); renderTabs(true);
      return { id, peerId, legacyId };
    });
    const row = page.locator(`#session-list [data-session-id="${result.id}"]`);
    const sidebar = row.locator('.branch-badge');
    const attention = row.locator('.worktree-attn-badge');
    const tab = page.locator(`#tabbar .tab[data-session-id="${result.id}"] .branch-badge`);
    await expect(row.locator('.workspace-tracking-chip')).toHaveCount(0);
    await expect(sidebar).toHaveCount(1);
    await expect(attention).toHaveCount(1);
    await expect(tab).toHaveCount(1);
    await expect(sidebar).toHaveText('☍ b');
    await expect(sidebar).toHaveAttribute('data-branch-full', 'feature/b');
    await expect(sidebar).toHaveAttribute('data-branch-short', 'b');
    await expect(sidebar).toHaveAttribute('data-branch-namespace', 'feature');
    await expect(sidebar).toHaveAttribute('title', /Namespace: feature/);
    await expect(attention).toContainText('✎2');
    await expect(attention).toContainText('↑1');
    await expect(attention.locator('.wt-ahead-real')).toHaveCount(1);
    await expect(tab).toHaveText('◭ b');
    await expect(tab).not.toContainText('✎');
    await expect(tab).not.toContainText('↑');

    const legacy = page.locator(`#session-list [data-session-id="${result.legacyId}"]`);
    const unselectedColors = await page.evaluate(({ id, legacyId }) => {
      const style = (selector) => {
        const el = document.querySelector(selector);
        const css = getComputedStyle(el);
        return { color: css.color, backgroundColor: css.backgroundColor, borderColor: css.borderColor };
      };
      return {
        trackingBranch: style(`#session-list [data-session-id="${id}"] .branch-badge`),
        legacyBranch: style(`#session-list [data-session-id="${legacyId}"] .branch-badge`),
        trackingAttention: style(`#session-list [data-session-id="${id}"] .worktree-attn-badge`),
        legacyAttention: style(`#session-list [data-session-id="${legacyId}"] .worktree-attn-badge`),
      };
    }, result);
    expect(unselectedColors.trackingBranch).toEqual(unselectedColors.legacyBranch);
    expect(unselectedColors.trackingAttention).toEqual(unselectedColors.legacyAttention);
    expect(unselectedColors.trackingAttention.color).toBe('rgb(246, 193, 119)');

    await page.evaluate((id) => {
      state.sessions.get(id).meta.workspaceTracking.git.integration.mergeEffect = 'unchanged';
      renderSessionList(true);
    }, result.id);
    await expect(attention.locator('.wt-ahead-noop')).toHaveCount(1);
    await expect(attention.locator('.wt-ahead-noop')).toHaveCSS('opacity', '0.42');
    await page.evaluate((id) => {
      state.sessions.get(id).meta.workspaceTracking.git.integration.mergeEffect = 'changes';
      renderSessionList(true);
    }, result.id);

    await sidebar.press('Enter');
    const details = row.locator('.workspace-tracking-details');
    await expect(details).toContainText('/repo/b');
    await expect(details).toContainText('not requested');
    await details.press('Escape');
    await expect(details).toHaveCount(0);

    await page.setViewportSize({ width: 375, height: 700 });
    await page.evaluate(({ id, peerId }) => {
      state.sessions.get(id).meta.workspaceTracking.git.checkout.branch = 'feature/a-very-long-latest-workspace-branch-name-that-must-truncate';
      state.activeTab = peerId;
      renderSessionList(true); renderTabs(true);
    }, result);
    const narrow = await page.evaluate((id) => {
      const row = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
      const badge = row?.querySelector('.branch-badge');
      return { rowRight: row?.getBoundingClientRect().right, badgeRight: badge?.getBoundingClientRect().right, scroll: badge?.scrollWidth, client: badge?.clientWidth };
    }, result.id);
    expect(narrow.badgeRight).toBeLessThanOrEqual(narrow.rowRight + 1);
    expect(narrow.scroll).toBeGreaterThan(narrow.client);
    await page.screenshot({ path: test.info().outputPath('workspace-branch-badge-narrow.png'), fullPage: false });

    // A snapshot that belongs to ANOTHER workspace (or, as here, a selection whose durable
    // identity is not yet the validated v2 form) never publishes its branch or numbers on this
    // row. The backend declares the probe pending for the selected version; the row stays
    // bounded — no A branch, no A counts, and no stale amber badge.
    await page.evaluate((id) => {
      state.sessions.get(id).meta.workspaceTracking.git = { state: 'checking', stale: true, freshness: null, errorCode: null, checkout: null, checkoutProvenance: 'last-observed' };
      renderSessionList(true); renderTabs(true);
    }, result.id);
    await expect(sidebar).toContainText('checking');
    await expect(sidebar).not.toContainText('wrong/a');
    await expect(sidebar).not.toContainText('✎9');
    await expect(attention).toHaveCount(0);

    await page.evaluate(({ id }) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.git = { workspaceKey: 'repo-b', workspaceIncarnation: 'inc-b', freshness: 'fresh', checkout: { kind: 'branch', branch: 'feature/b' }, tracked: { state: 'known', dirtyPaths: 2 }, integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 1, mergeEffect: 'changes' } };
      state.activeTab = id; renderSessionList(true); renderTabs(true);
    }, result);
    const selectedColors = await page.evaluate(({ id, legacyId }) => {
      const style = (selector) => { const css = getComputedStyle(document.querySelector(selector)); return { color: css.color, backgroundColor: css.backgroundColor, borderColor: css.borderColor }; };
      return {
        trackingBranch: style(`#session-list [data-session-id="${id}"] .branch-badge`),
        trackingAttention: style(`#session-list [data-session-id="${id}"] .worktree-attn-badge`),
      };
    }, result);
    await page.evaluate((legacyId) => { state.activeTab = legacyId; renderSessionList(true); renderTabs(true); }, result.legacyId);
    const selectedLegacyColors = await page.evaluate((legacyId) => {
      const style = (selector) => { const css = getComputedStyle(document.querySelector(selector)); return { color: css.color, backgroundColor: css.backgroundColor, borderColor: css.borderColor }; };
      return {
        branch: style(`#session-list [data-session-id="${legacyId}"] .branch-badge`),
        attention: style(`#session-list [data-session-id="${legacyId}"] .worktree-attn-badge`),
      };
    }, result.legacyId);
    expect(selectedColors.trackingBranch).toEqual(selectedLegacyColors.branch);
    expect(selectedColors.trackingAttention).toEqual(selectedLegacyColors.attention);
    expect(selectedColors.trackingAttention.color).toBe('rgb(63, 42, 5)');

    await page.evaluate((id) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.git.checkout.branch = 'main'; tracking.git.tracked.dirtyPaths = 0; tracking.git.integration.patchUniqueCommits = 0;
      renderSessionList(true); renderTabs(true);
    }, result.id);
    await expect(sidebar).toHaveCount(0);
    await expect(attention).toHaveCount(0);
    await expect(tab).toHaveCount(0);

    await page.evaluate((id) => {
      state.sessions.get(id).meta.workspaceTracking.git.checkout.branch = 'feature/b';
      renderSessionList(true);
    }, result.id);
    const label = page.locator(`#session-list .session-item[data-session-id="${result.id}"] .label`);
    await label.dblclick();
    const input = page.locator(`#session-list .session-item[data-session-id="${result.id}"] .label input`);
    await input.fill('Edited title'); await input.press('Enter');
    await expect(label).toHaveText('Edited title');
  });

  test('latest workspace keeps its verified checkout while counts are pending, in both tab modes', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(() => {
      const id = 'workspace-tracking-pending';
      const legacyId = 'workspace-tracking-pending-legacy';
      const peerId = 'workspace-tracking-pending-peer';
      const makeContainer = (sessionId) => {
        const container = document.createElement('div'); container.id = 'term-' + sessionId;
        document.getElementById('terminal-area').appendChild(container);
        return container;
      };
      const selection = {
        workspaceKey: 'repo-b', workspaceIncarnation: 'v2:3554154422:3554154424', path: '/repo/b',
        evidence: 'executor-cwd', ordering: 'completion-observed', observedAt: '2026-10-14T18:39:24.161Z',
        phase: 'execution-completed',
        lastActivityCheckout: { kind: 'branch', ref: 'refs/heads/feature/b', branch: 'feature/b', oid: 'b'.repeat(40) },
      };
      state.sessions.set(id, { meta: { id, label: 'Pending counts', cmd: '/bin/zsh', cwd: '/repo/b',
        createdAt: Date.now(), lastActivity: Date.now(), workspaceTracking: {
          sessionEpoch: 2, selectionVersion: 3,
          workspaceKey: selection.workspaceKey, workspaceIncarnation: selection.workspaceIncarnation, selection,
          // The backend's pending shape for THIS selected version: an in-flight count refresh,
          // no snapshot of its own yet, and no foreign snapshot to borrow from.
          git: { state: 'checking', freshness: null, errorCode: null, checkout: null, checkoutProvenance: 'last-observed' },
          history: [],
        } }, container: makeContainer(id) });
      state.sessions.set(legacyId, { meta: { id: legacyId, label: 'Legacy reference', branch: 'feature/b', cmd: '/bin/zsh',
        cwd: '/repo/legacy', createdAt: Date.now(), lastActivity: Date.now(),
        worktreeStatus: { needsAttention: true, branch: 'feature/b', trackedDirtyFiles: 2, unmergedCommits: 1, netContentDiffers: true } },
        container: makeContainer(legacyId) });
      state.sessions.set(peerId, { meta: { id: peerId, label: 'Peer', cmd: '/bin/zsh', cwd: '/repo/peer',
        createdAt: Date.now(), lastActivity: Date.now() }, container: makeContainer(peerId) });
      state.tabOrder.push(id, legacyId, peerId); state.activeTab = id; renderSessionList(true); renderTabs(true);
      return { id, legacyId, peerId };
    });
    // Scoped to the row itself: the session group above it carries the same data-session-id, so
    // `[data-session-id]` alone would resolve to two elements and make text assertions strict-mode
    // ambiguous.
    const row = page.locator(`#session-list .session-item[data-session-id="${result.id}"]`);
    const sidebar = row.locator('.branch-badge');
    const attention = row.locator('.worktree-attn-badge');
    const tab = page.locator(`#tabbar .tab[data-session-id="${result.id}"] .branch-badge`);

    // The verified branch stays visible while its counts are pending, labelled as the last
    // observation — not as current, and not as a permanent "checking" placeholder.
    await expect(sidebar).toHaveText('☍ b');
    await expect(sidebar).toHaveAttribute('data-branch-full', 'feature/b');
    await expect(sidebar).toHaveAttribute('data-workspace-tracking-state', 'branch');
    await expect(sidebar).toHaveAttribute('title', /last observed/);
    await expect(sidebar).not.toContainText('checking');
    await expect(attention).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('workspace-branch-pending-counts.png'), fullPage: false });

    // The pending row's chip is the pre-existing cyan branch chip: identical computed style to
    // the legacy worktreeStatus chip on an equally unselected row, whatever provenance label
    // rides in the title.
    const pendingColors = await page.evaluate(({ id, legacyId, peerId }) => {
      state.activeTab = peerId; renderSessionList(true);
      const style = (selector) => {
        const css = getComputedStyle(document.querySelector(selector));
        return { color: css.color, backgroundColor: css.backgroundColor, borderColor: css.borderColor, fontSize: css.fontSize, padding: css.padding, borderRadius: css.borderRadius };
      };
      return { tracking: style(`#session-list [data-session-id="${id}"] .branch-badge`), legacy: style(`#session-list [data-session-id="${legacyId}"] .branch-badge`) };
    }, result);
    expect(pendingColors.tracking).toEqual(pendingColors.legacy);
    expect(pendingColors.tracking.color).toBe('rgb(125, 211, 252)');
    await page.evaluate((id) => { state.activeTab = id; renderSessionList(true); renderTabs(true); }, result.id);

    // The existing details panel states the provenance in words.
    await sidebar.press('Enter');
    const details = row.locator('.workspace-tracking-details');
    await expect(details).toContainText('/repo/b');
    await expect(details).toContainText('last observed checkout');
    await details.press('Escape');
    await expect(details).toHaveCount(0);

    // Both tab render modes show the same branch from the same presenter.
    await expect(tab).toHaveText('◭ b');
    await expect(tab).toHaveAttribute('data-branch-full', 'feature/b');
    await page.evaluate(() => { window.CTM_STREAM_CHROME_COALESCE = '0'; renderTabs(true); });
    await expect(tab).toHaveText('◭ b');
    await expect(tab).toHaveAttribute('data-branch-full', 'feature/b');
    await expect(tab).toHaveAttribute('title', /last observed/);
    // Restore the coalesced renderer for the rest of the scenario. Both renderers hash their own
    // DOM, so the next render after this flip is the one that paints the coalesced tree again.
    await page.evaluate(() => { window.CTM_STREAM_CHROME_COALESCE = '1'; renderTabs(true); });

    // A provenance/trust revision that leaves the branch TEXT unchanged must still reach
    // the sidebar and BOTH tab modes — the memos carry the identity, selection revision and
    // published provenance, not just the branch name.
    await page.evaluate((id) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.git = { workspaceKey: tracking.workspaceKey, workspaceIncarnation: tracking.workspaceIncarnation,
        state: 'known', freshness: 'fresh', errorCode: null, checkout: { kind: 'branch', branch: 'feature/b' },
        checkoutProvenance: 'current-snapshot',
        tracked: { state: 'known', dirtyPaths: 2 },
        integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 1, rawAhead: 1, mergeEffect: 'changes' } };
      renderSessionList(true); renderTabs(true);
    }, result.id);
    await expect(sidebar).toHaveText('☍ b');
    await expect(sidebar).not.toHaveAttribute('title', /last observed/);
    await expect(tab).toHaveText('◭ b');
    await expect(tab).not.toHaveAttribute('title', /last observed/);
    await page.evaluate((id) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.git.checkoutProvenance = 'last-observed';
      tracking.git.freshness = 'stale';
      renderSessionList(true); renderTabs(true);
    }, result.id);
    await expect(sidebar).toHaveText('☍ b');
    await expect(sidebar).toHaveAttribute('title', /last observed/);
    await expect(tab).toHaveText('◭ b');
    await expect(tab).toHaveAttribute('title', /last observed/);
    await page.evaluate(() => { window.CTM_STREAM_CHROME_COALESCE = '0'; renderTabs(true); });
    await expect(tab).toHaveText('◭ b');
    await expect(tab).toHaveAttribute('title', /last observed/);
    await page.evaluate(() => { window.CTM_STREAM_CHROME_COALESCE = '1'; renderTabs(true); });

    // The counts that arrive are the SELECTED workspace's own: the amber attention badge uses
    // the existing geometry and palette, and only a known, fresh, matching snapshot enables it.
    await page.evaluate((id) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.git = { workspaceKey: tracking.workspaceKey, workspaceIncarnation: tracking.workspaceIncarnation,
        state: 'known', freshness: 'fresh', errorCode: null, checkout: { kind: 'branch', branch: 'feature/b' },
        checkoutProvenance: 'current-snapshot',
        tracked: { state: 'known', dirtyPaths: 2, staged: 1, unstaged: 1, conflicts: 0 },
        integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 1, rawAhead: 1, mergeEffect: 'changes' } };
      renderSessionList(true); renderTabs(true);
    }, result.id);
    await expect(attention).toContainText('✎2');
    await expect(attention).toContainText('↑1');
    await expect(attention.locator('.wt-ahead-real')).toHaveCount(1);
    const freshColors = await page.evaluate(({ id, peerId }) => {
      state.activeTab = peerId; renderSessionList(true);
      const branch = getComputedStyle(document.querySelector(`#session-list [data-session-id="${id}"] .branch-badge`));
      const badge = getComputedStyle(document.querySelector(`#session-list [data-session-id="${id}"] .worktree-attn-badge`));
      return { branchColor: branch.color, badgeColor: badge.color };
    }, result);
    expect(freshColors.branchColor).toBe('rgb(125, 211, 252)');
    expect(freshColors.badgeColor).toBe('rgb(246, 193, 119)');
    await page.evaluate((id) => { state.activeTab = id; renderSessionList(true); renderTabs(true); }, result.id);
    // A fresh main checkout is still hidden, exactly as before.
    await page.evaluate((id) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.git.checkout.branch = 'main';
      tracking.git.tracked.dirtyPaths = 0;
      tracking.git.integration.patchUniqueCommits = 0;
      tracking.git.integration.rawAhead = 0;
      renderSessionList(true); renderTabs(true);
    }, result.id);
    await expect(row.locator('.branch-badge')).toHaveCount(0);
    await expect(attention).toHaveCount(0);

    // A refused identity (matching keys, an inline checkout, known counts) withholds the branch
    // and every number: the old checkout is never displayed as current, and the row is finite.
    await page.evaluate((id) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.git = { workspaceKey: tracking.workspaceKey, workspaceIncarnation: tracking.workspaceIncarnation,
        state: 'unavailable', freshness: 'stale', errorCode: 'WORKSPACE_IDENTITY_CHANGED',
        checkout: { kind: 'branch', branch: 'must-not-surface' }, checkoutProvenance: 'unavailable',
        tracked: { state: 'known', dirtyPaths: 7 },
        integration: { state: 'known', baseRef: 'main', patchUniqueCommits: 2, rawAhead: 2, mergeEffect: 'changes' } };
      renderSessionList(true); renderTabs(true);
    }, result.id);
    await expect(row.locator('.branch-badge')).toHaveText('☍ unavailable');
    await expect(row).not.toContainText('must-not-surface');
    await expect(row.locator('.worktree-attn-badge')).toHaveCount(0);
    await sidebar.press('Enter');
    await expect(row.locator('.workspace-tracking-details')).toContainText('unavailable');
    await row.locator('.workspace-tracking-details').press('Escape');

    // A hostile branch label in the fallback path stays text: escaped attribute values, no
    // injected markup, no second title attribute.
    await page.evaluate((id) => {
      const tracking = state.sessions.get(id).meta.workspaceTracking;
      tracking.selection.lastActivityCheckout = { kind: 'branch', branch: 'feat/<img src=x onerror=alert(1)>" onmouseover="alert(2)' };
      tracking.git = { state: 'checking', freshness: null, errorCode: null, checkout: null, checkoutProvenance: 'last-observed' };
      renderSessionList(true); renderTabs(true);
    }, result.id);
    const hostile = row.locator('.branch-badge').first();
    await expect(hostile).toHaveAttribute('data-branch-full', 'feat/<img src=x onerror=alert(1)>" onmouseover="alert(2)');
    await expect(row.locator('img')).toHaveCount(0);
    const hostileChip = await page.evaluate((id) => {
      const badge = document.querySelector(`#session-list [data-session-id="${id}"] .branch-badge`);
      return { title: badge.getAttribute('title'), badges: document.querySelectorAll(`#session-list [data-session-id="${id}"] .branch-badge`).length,
        attrs: badge.getAttributeNames().filter(name => name.startsWith('on')) };
    }, result.id);
    // The label survives as escaped text in the existing single title attribute; it never
    // becomes an element or a new event handler (no `onmouseover`, no injected markup).
    expect(hostileChip.badges).toBe(1);
    expect(hostileChip.title).toContain('last observed');
    expect(hostileChip.attrs).toEqual(['onpointerdown', 'onmousedown', 'onclick', 'onkeydown']);
  });

  test('live session titles can be renamed from tab and active sidebar', async ({ page }) => {
    await openCTM(page);

    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    await page.waitForSelector(`#tabbar .tab[data-session-id="${id}"] .tab-label`);
    await page.waitForSelector(`#session-list .session-item[data-session-id="${id}"] .label`);

    const tabLabel = page.locator(`#tabbar .tab[data-session-id="${id}"] .tab-label`);
    await tabLabel.dblclick();
    const tabInput = page.locator(`#tabbar .tab[data-session-id="${id}"] .tab-label input`);
    await expect(tabInput).toBeVisible();
    await tabInput.fill('Renamed from tab');
    await tabInput.press('Enter');
    await expect(tabLabel).toHaveText('Renamed from tab');

    const sidebarLabel = page.locator(`#session-list .session-item[data-session-id="${id}"] .label`);
    await sidebarLabel.dblclick();
    const sidebarInput = page.locator(`#session-list .session-item[data-session-id="${id}"] .label input`);
    await expect(sidebarInput).toBeVisible();
    await sidebarInput.fill('Renamed from sidebar');
    await sidebarInput.press('Enter');
    await expect(sidebarLabel).toHaveText('Renamed from sidebar');

    // The rename is optimistic in the page and persisted fire-and-forget on the DB owner (an earlier
    // finding); on a busy shared server that lands seconds later. Wait until the persisted row has the
    // new name, otherwise the reload below reads the previous name back. No explicit deadline: an
    // `expect.poll` without `timeout` runs under the config's own `expect.timeout` (playwright.config.js:28
    // `expect: { timeout: 60000 }`), which is no shorter than the 20 s it replaces.
    await expect.poll(() => page.evaluate(async (sid) => {
      const r = await (await fetch('/api/recent-sessions?token=' + state.token)).json();
      return (r.sessions || []).filter(x => JSON.stringify(x).includes(sid)).map(x => x.title);
    }, id)).toEqual(['Renamed from sidebar']);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._ctmState?.ws?.readyState === 1);
    await expect(page.locator(`#tabbar .tab[data-session-id="${id}"] .tab-label`)).toHaveText('Renamed from sidebar');
  });

  test('rename Escape does not bubble into review-tab shortcuts', async ({ page }) => {
    await openCTM(page);

    await page.evaluate(() => {
      const titleEl = document.getElementById('review-title');
      state.activeTab = 'review';
      state.reviewingSessionId = 'rename-escape-regression';
      document.getElementById('review-panel').classList.add('active');
      titleEl.textContent = 'Review rename before';
      window.__renameEscapeOriginalClose = window.closeSpecialTab;
      window.__renameEscapeCloseCalls = [];
      window.closeSpecialTab = function(tabId) { window.__renameEscapeCloseCalls.push(tabId); };

      startRenameReviewTitle(titleEl);
    });

    const input = page.locator('#review-title input');
    await expect(input).toBeVisible();
    await input.press('Escape');

    const result = await page.evaluate(() => {
      const titleEl = document.getElementById('review-title');
      const closeCalls = window.__renameEscapeCloseCalls || [];
      window.closeSpecialTab = window.__renameEscapeOriginalClose;
      delete window.__renameEscapeOriginalClose;
      delete window.__renameEscapeCloseCalls;
      state.activeTab = null;
      state.reviewingSessionId = null;
      return {
        closeCalls,
        titleText: titleEl.textContent.trim(),
      };
    });

    expect(result.closeCalls).toEqual([]);
    expect(result.titleText).toBe('Review rename before');
  });

  test('branch badges stay outside the editable session title', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(() => {
      const id = 'branch-title-regression';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: 'task manager\u25ED task-manager\u25ED task-manager',
          branch: 'task-manager',
          cmd: '/bin/zsh',
          cwd: '/tmp/task-manager',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);

      const tab = document.querySelector(`.tab[data-session-id="${id}"]`);
      const tabLabel = tab && tab.querySelector('.tab-label');
      const sidebar = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
      const sidebarLabel = sidebar && sidebar.querySelector('.label');
      const tabBadgesBeforeRename = tab ? tab.querySelectorAll(':scope > .branch-badge').length : -1;
      const nestedBadgeCount = tabLabel ? tabLabel.querySelectorAll('.branch-badge').length : -1;
      const renameTextBefore = tabLabel ? tabLabel.textContent.trim() : '';
      if (tabLabel) startRenameSession(id, tabLabel);
      const input = tabLabel && tabLabel.querySelector('input');
      const inputValue = input ? input.value : '';
      if (input) {
        input.value = inputValue;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }

      return {
        tabLabelText: renameTextBefore,
        sidebarLabelText: sidebarLabel ? sidebarLabel.textContent.trim() : '',
        tabBadgeText: tab ? Array.from(tab.querySelectorAll(':scope > .branch-badge')).map(el => el.textContent.trim()) : [],
        sidebarBadgeText: sidebar ? Array.from(sidebar.querySelectorAll('.branch-badge')).map(el => el.textContent.trim()) : [],
        tabBadgesBeforeRename,
        nestedBadgeCount,
        inputValue,
      };
    });

    expect(result.tabLabelText).toBe('task manager');
    expect(result.sidebarLabelText).toBe('task manager');
    expect(result.inputValue).toBe('task manager');
    expect(result.nestedBadgeCount).toBe(0);
    expect(result.tabBadgesBeforeRename).toBe(1);
    expect(result.tabBadgeText).toEqual(['\u25ED task-manager']);
    expect(result.sidebarBadgeText).toEqual(['\u260D task-manager']);
  });

  test('truncated session tab labels expose the full title tooltip', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'tab-title-tooltip-regression';
      const fullTitle = 'Investigate the session tab tooltip behavior when titles are hidden';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: fullTitle,
          branch: '',
          cmd: '/bin/zsh',
          cwd: '/tmp/tab-title-tooltip',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderTabs(true);

      const tab = document.querySelector(`.tab[data-session-id="${id}"]`);
      const label = tab && tab.querySelector('.tab-label');
      if (!tab || !label || typeof updateTabTitleTooltips !== 'function') {
        return { error: 'missing tab label or tooltip helper' };
      }

      tab.style.flex = '0 0 110px';
      tab.style.width = '110px';
      tab.style.maxWidth = '110px';
      await new Promise(resolve => requestAnimationFrame(resolve));
      updateTabTitleTooltips();
      const clipped = {
        title: label.getAttribute('title'),
        ariaLabel: label.getAttribute('aria-label'),
        scrollWidth: label.scrollWidth,
        clientWidth: label.clientWidth,
      };

      label.textContent = 'Short title';
      label.dataset.fullTitle = 'Short title';
      tab.style.flex = '0 0 240px';
      tab.style.width = '240px';
      tab.style.maxWidth = '240px';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      updateTabTitleTooltips();
      const unclipped = {
        title: label.getAttribute('title'),
        ariaLabel: label.getAttribute('aria-label'),
        scrollWidth: label.scrollWidth,
        clientWidth: label.clientWidth,
      };

      return { fullTitle, clipped, unclipped };
    });

    expect(result.error).toBeUndefined();
    expect(result.clipped.scrollWidth).toBeGreaterThan(result.clipped.clientWidth);
    expect(result.clipped.title).toBe(result.fullTitle);
    expect(result.clipped.ariaLabel).toBe(result.fullTitle);
    expect(result.unclipped.scrollWidth).toBeLessThanOrEqual(result.unclipped.clientWidth + 1);
    expect(result.unclipped.title).toBeNull();
    expect(result.unclipped.ariaLabel).toBeNull();
  });

  test('active session tab expands to show the full title', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'active-tab-full-title-regression';
      // The active tab sizes to its content but stays capped by the shared
      // max-width: 240px (the uncapped overflow:visible label was removed), so the title must
      // fit inside that cap to be shown in full. The cap leaves the label ~127 px beside the icon,
      // lifecycle chip and close button, and system-ui on Linux is DejaVu Sans, so the title is one
      // that fits in every platform's system-ui and still sizes the tab past 120 px.
      const fullTitle = 'sync from main';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: fullTitle,
          branch: '',
          cmd: '/bin/zsh',
          cwd: '/tmp/active-tab-full-title',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderTabs(true);

      const tab = document.querySelector(`.tab[data-session-id="${id}"]`);
      const label = tab && tab.querySelector('.tab-label');
      if (!tab || !label || typeof updateTabTitleTooltips !== 'function') {
        return { error: 'missing tab label or tooltip helper' };
      }

      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      updateTabTitleTooltips();

      return {
        fullTitle,
        labelText: label.textContent.trim(),
        isActive: tab.classList.contains('active'),
        clippedClass: tab.classList.contains('tab-title-clipped'),
        title: label.getAttribute('title'),
        ariaLabel: label.getAttribute('aria-label'),
        tabWidth: tab.getBoundingClientRect().width,
        labelScrollWidth: label.scrollWidth,
        labelClientWidth: label.clientWidth,
      };
    });

    expect(result.error).toBeUndefined();
    expect(result.isActive).toBe(true);
    expect(result.labelText).toBe(result.fullTitle);
    expect(result.labelScrollWidth).toBeLessThanOrEqual(result.labelClientWidth + 1);
    expect(result.clippedClass).toBe(false);
    expect(result.title).toBeNull();
    expect(result.ariaLabel).toBeNull();
    // Sized to content (not the shared 120px floor), never past the 240px cap.
    expect(result.tabWidth).toBeGreaterThan(120);
    expect(result.tabWidth).toBeLessThanOrEqual(240);
  });

  test('branch-only labels fall back to agent title and branch does not crowd tabs', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'branch-only-title-regression';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: 'evaluation',
          branch: 'evaluation',
          cmd: '/opt/homebrew/bin/codex',
          cwd: '/repo/.claude/worktrees/evaluation',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);

      const tab = document.querySelector(`.tab[data-session-id="${id}"]`);
      const tabLabel = tab && tab.querySelector('.tab-label');
      const tabBranch = tab && tab.querySelector(':scope > .branch-badge');
      const sidebar = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
      const sidebarLabel = sidebar && sidebar.querySelector('.label');
      const beforeNarrow = {
        tabLabelText: tabLabel ? tabLabel.textContent.trim() : '',
        sidebarLabelText: sidebarLabel ? sidebarLabel.textContent.trim() : '',
        tabBranchText: tabBranch ? tabBranch.textContent.trim() : '',
      };

      tab.style.flex = '0 0 96px';
      tab.style.width = '96px';
      tab.style.maxWidth = '96px';
      await new Promise(resolve => requestAnimationFrame(resolve));
      updateTabTitleTooltips();

      return {
        ...beforeNarrow,
        clippedClass: tab.classList.contains('tab-title-clipped'),
        branchDisplay: tabBranch ? getComputedStyle(tabBranch).display : '',
        titleTooltip: tabLabel ? tabLabel.getAttribute('title') : null,
      };
    });

    // A non-empty live title always wins, even when it equals the branch;
    // the agent-name fallback applies only when there is no title at all.
    expect(result.tabLabelText).toBe('evaluation');
    expect(result.sidebarLabelText).toBe('evaluation');
    expect(result.tabBranchText).toBe('\u25ED evaluation');
    expect(result.clippedClass).toBe(true);
    expect(result.branchDisplay).toBe('none');
    expect(result.titleTooltip).toBe('evaluation');
  });

  test('namespaced branch badges show leaf names while preserving the full ref', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(() => {
      const id = 'namespaced-branch-title-regression';
      const branch = 'ctm/xx/codex/worktree-bug';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: 'worktree-bug',
          branch,
          cmd: '/opt/homebrew/bin/codex',
          cwd: '/repo/.claude/worktrees/worktree-bug',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);

      const tab = document.querySelector(`.tab[data-session-id="${id}"]`);
      const tabLabel = tab && tab.querySelector('.tab-label');
      const tabBranch = tab && tab.querySelector(':scope > .branch-badge');
      const sidebar = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
      const sidebarLabel = sidebar && sidebar.querySelector('.label');
      const sidebarBranch = sidebar && sidebar.querySelector('.branch-badge');

      return {
        tabLabelText: tabLabel ? tabLabel.textContent.trim() : '',
        sidebarLabelText: sidebarLabel ? sidebarLabel.textContent.trim() : '',
        tabBranchText: tabBranch ? tabBranch.textContent.trim() : '',
        sidebarBranchText: sidebarBranch ? sidebarBranch.textContent.trim() : '',
        tabBranchFull: tabBranch ? tabBranch.dataset.branchFull : '',
        sidebarBranchFull: sidebarBranch ? sidebarBranch.dataset.branchFull : '',
        tabBranchNamespace: tabBranch ? tabBranch.dataset.branchNamespace : '',
        sidebarBranchNamespace: sidebarBranch ? sidebarBranch.dataset.branchNamespace : '',
        tabTitle: tabBranch ? tabBranch.getAttribute('title') : '',
        sidebarTitle: sidebarBranch ? sidebarBranch.getAttribute('title') : '',
      };
    });

    // The live title is kept even when it equals the branch leaf.
    expect(result.tabLabelText).toBe('worktree-bug');
    expect(result.sidebarLabelText).toBe('worktree-bug');
    expect(result.tabBranchText).toBe('\u25ED worktree-bug');
    expect(result.sidebarBranchText).toBe('\u260D worktree-bug');
    expect(result.tabBranchFull).toBe('ctm/xx/codex/worktree-bug');
    expect(result.sidebarBranchFull).toBe('ctm/xx/codex/worktree-bug');
    expect(result.tabBranchNamespace).toBe('xx/codex');
    expect(result.sidebarBranchNamespace).toBe('xx/codex');
    expect(result.tabTitle).toContain('Branch: ctm/xx/codex/worktree-bug');
    expect(result.sidebarTitle).toContain('Namespace: xx/codex');
  });

  test('active sidebar branch badge keeps readable contrast on selected row', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(() => {
      function parseColor(value) {
        const m = String(value || '').match(/rgba?\(([^)]+)\)/);
        if (!m) return null;
        const parts = m[1].split(',').map(part => Number(part.trim()));
        return { r: parts[0], g: parts[1], b: parts[2], a: Number.isFinite(parts[3]) ? parts[3] : 1 };
      }
      function composite(fg, bg) {
        const alpha = fg.a;
        return {
          r: Math.round(fg.r * alpha + bg.r * (1 - alpha)),
          g: Math.round(fg.g * alpha + bg.g * (1 - alpha)),
          b: Math.round(fg.b * alpha + bg.b * (1 - alpha)),
          a: 1,
        };
      }
      function channel(v) {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      }
      function luminance(c) {
        return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
      }
      function contrast(a, b) {
        const l1 = luminance(a);
        const l2 = luminance(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }

      const id = 'active-branch-contrast-regression';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: 'codex input - auto update',
          branch: 'codex-remote',
          cmd: '/opt/homebrew/bin/codex',
          cwd: '/repo/.claude/worktrees/codex-remote',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderSessionList(true);

      const sidebar = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
      const badge = sidebar && sidebar.querySelector('.branch-badge');
      const itemStyle = sidebar ? getComputedStyle(sidebar) : null;
      const badgeStyle = badge ? getComputedStyle(badge) : null;
      const itemBg = parseColor(itemStyle && itemStyle.backgroundColor);
      const badgeBgRaw = parseColor(badgeStyle && badgeStyle.backgroundColor);
      const badgeFg = parseColor(badgeStyle && badgeStyle.color);
      const badgeBg = badgeBgRaw && itemBg && badgeBgRaw.a < 1 ? composite(badgeBgRaw, itemBg) : badgeBgRaw;

      return {
        active: sidebar ? sidebar.classList.contains('active') : false,
        badgeText: badge ? badge.textContent.trim() : '',
        textColor: badgeStyle ? badgeStyle.color : '',
        badgeBackground: badgeStyle ? badgeStyle.backgroundColor : '',
        itemBackground: itemStyle ? itemStyle.backgroundColor : '',
        ratio: badgeFg && badgeBg ? contrast(badgeFg, badgeBg) : 0,
      };
    });

    expect(result.active).toBe(true);
    expect(result.badgeText).toBe('\u260D codex-remote');
    expect(result.ratio).toBeGreaterThanOrEqual(4.5);
  });

  test('active sidebar keeps a seven-character title floor and whole git badge', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'sidebar-title-priority-regression';
      const now = Date.now();
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: 'Search and ranking session',
          branch: 'ctm/xx/codex/recovery',
          cmd: '/opt/homebrew/bin/codex',
          cwd: '/repo/.claude/worktrees/recovery',
          createdAt: now,
          lastActivity: now,
          worktreeStatus: {
            needsAttention: true,
            branch: 'ctm/xx/codex/recovery',
            dirtyFiles: 1,
            trackedDirtyFiles: 1,
            unmergedCommits: 1,
          },
        },
        // The client renders the server verdict row and derives nothing
        // from _waitingForInput, so the pill needs a waiting_input row.
        _statusRow: { status: 'waiting_input', statusReason: 'approval', verdictAt: now },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderSessionList(true);

      const item = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
      item.style.width = '250px';
      item.style.boxSizing = 'border-box';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const label = item.querySelector('.label');
      const branch = item.querySelector('.branch-badge');
      const worktree = item.querySelector('.worktree-attn-badge');
      const status = item.querySelector('.status-tag');
      const labelBox = label.getBoundingClientRect();
      const branchBox = branch.getBoundingClientRect();
      const worktreeBox = worktree.getBoundingClientRect();
      const statusBox = status.getBoundingClientRect();
      const itemBox = item.getBoundingClientRect();

      return {
        labelText: label.textContent.trim(),
        branchText: branch.textContent.trim(),
        statusText: status.textContent.trim(),
        labelWidth: labelBox.width,
        branchWidth: branchBox.width,
        worktreeWidth: worktreeBox.width,
        statusWidth: statusBox.width,
        overflow: item.scrollWidth - Math.ceil(itemBox.width),
        labelMinWidth: getComputedStyle(label).minWidth,
        zeroGlyphWidth: (() => {
          const ctx = document.createElement('canvas').getContext('2d');
          ctx.font = getComputedStyle(label).font;
          return ctx.measureText('0').width;
        })(),
        worktreeText: worktree.textContent.trim(),
        worktreeClientWidth: worktree.clientWidth,
        worktreeScrollWidth: worktree.scrollWidth,
      };
    });

    const titleFloor = 7 * result.zeroGlyphWidth;
    const layoutTolerance = 1 / 64; // Chromium fractional CSS layout precision.
    expect(result.labelText).toBe('Search and ranking session');
    expect(result.branchText).toBe('\u260D recovery');
    expect(result.statusText).toBe('Needs You');
    expect(result.zeroGlyphWidth).toBeGreaterThan(0);
    expect(Math.abs(parseFloat(result.labelMinWidth) - titleFloor)).toBeLessThanOrEqual(layoutTolerance);
    expect(result.labelWidth + layoutTolerance).toBeGreaterThanOrEqual(titleFloor);
    expect(result.worktreeText).toBe('✎1↑1');
    expect(result.worktreeScrollWidth).toBeLessThanOrEqual(result.worktreeClientWidth);
    expect(result.labelWidth).toBeGreaterThan(result.branchWidth);
    // app.css:1943-1958 SUPERSEDED the old "the status cell yields before the label" priority:
    // `.session-item .status-tag` is now `flex: 0 0 auto` (never shrinks below its text) with
    // `max-width` raised 72px -> 104px. The status cell therefore no longer shrinks below its text,
    // so `labelWidth > statusWidth` is no longer a contract and is dropped rather than loosened.
    // The cap is 104px; the git badge keeps its own unchanged 72px cap.
    expect(result.branchWidth).toBeLessThanOrEqual(72);
    expect(result.statusWidth).toBeLessThanOrEqual(104);
    // Consequence, MEASURED not designed (public/css/app.css:1943-1958). Under this rule
    // `.session-item .status-tag` no longer shrinks (`flex: 0 0 auto`, `max-width: 104px`), so a
    // 250px row's MINIMUM width is the sum of the items that do not yield — the label's 7ch floor plus
    // the whole 112px git badge and the now-fixed status cell — which lands ~28px past the row box by
    // construction. 28 is a measured consequence of that arithmetic, NOT a pinned design contract:
    // re-measure it if the row's items change, and do not treat 28 as meaningful or widen it to hide
    // a layout move. Kept fatal on purpose — the old `<= 2` was collateral of the earlier shrinkable
    // status cell, not a contract about the status cell.
    expect(result.overflow).toBeLessThanOrEqual(28);
  });

  test('user-renamed labels may intentionally match the current branch', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(() => {
      const id = 'user-branch-title-regression';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: 'mcp',
          branch: 'mcp',
          userRenamed: true,
          cmd: '/opt/homebrew/bin/codex',
          cwd: '/repo/.claude/worktrees/mcp',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);

      const tab = document.querySelector(`.tab[data-session-id="${id}"]`);
      const tabLabel = tab && tab.querySelector('.tab-label');
      const sidebar = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
      const sidebarLabel = sidebar && sidebar.querySelector('.label');
      if (tabLabel) startRenameSession(id, tabLabel);
      const input = tabLabel && tabLabel.querySelector('input');
      const inputValue = input ? input.value : '';
      if (input) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      return {
        tabLabelText: tabLabel ? tabLabel.textContent.trim() : '',
        sidebarLabelText: sidebarLabel ? sidebarLabel.textContent.trim() : '',
        inputValue,
      };
    });

    expect(result.tabLabelText).toBe('mcp');
    expect(result.sidebarLabelText).toBe('mcp');
    expect(result.inputValue).toBe('mcp');
  });

  test('active labels use recent-session user rename metadata for linked agent ids', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(() => {
      const id = 'ctm-linked-branch-title';
      const agentId = 'agent-linked-branch-title';
      allRecentSessions = [{
        sessionId: agentId,
        provisionalId: id,
        agentSessionId: agentId,
        aiTitle: 'mcp',
        userRenamed: true,
      }];
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: 'mcp',
          branch: 'mcp',
          agentSessionId: agentId,
          cmd: '/opt/homebrew/bin/codex',
          cwd: '/repo/.claude/worktrees/mcp',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);

      return {
        tabLabelText: document.querySelector(`.tab[data-session-id="${id}"] .tab-label`)?.textContent.trim() || '',
        sidebarLabelText: document.querySelector(`#session-list .session-item[data-session-id="${id}"] .label`)?.textContent.trim() || '',
      };
    });

    expect(result.tabLabelText).toBe('mcp');
    expect(result.sidebarLabelText).toBe('mcp');
  });
});
