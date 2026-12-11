// @ts-check
'use strict';

// Split: the sidebar-worker fixtures the
// two sidebar render specs now share -- sidebar-worker-nesting.spec.js and the cases
// split out into sidebar-worker-done-fold.spec.js to keep both files under file-size-lint's 1500-line
// cap. Sibling-module convention, exactly as mobile-session-header-fit.helpers.js is shared by
// mobile-session-header-fit.spec.js and mobile-wake-banner.spec.js: one definition, next to the specs.

const { expect } = require('@playwright/test');

// A fresh /ctm-dev boot (no sessions ever created, no provider configured) lands on the
// Memda Setup / welcome view with the session sidebar collapsed — the same state
// `tests/rendering/scenarios/sidebar-width-persistence.spec.js`'s `showSidebar()` and
// `conversation-layout.spec.js`'s `beforeEach` each work around, for the sidebar-width and
// setup-panel-overlay halves of it respectively. Reused verbatim here: force the sidebar
// open (`sidebar-width-persistence.spec.js`'s technique) and deactivate whichever
// `#welcome`/`*-panel` boot view is showing (`conversation-layout.spec.js`'s technique), so
// `#session-list` is the thing actually on screen for the screenshot, not the setup page
// behind it.
async function revealSessionsSidebar(page) {
  await page.evaluate(() => {
    state.sidebarCollapsed = false;
    state.sidebarManuallyHidden = false;
    document.getElementById('sidebar')?.classList.remove('collapsed');
    const handle = document.getElementById('sidebar-resize');
    if (handle) handle.style.display = '';
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.style.display = 'none';
    const area = document.getElementById('terminal-area');
    if (area) {
      Array.from(area.children).forEach((child) => {
        if (child.id && /-panel$/.test(child.id)) {
          child.classList.remove('active');
          child.style.display = 'none';
        }
      });
    }
  });
}

// Delegated-worker lifecycle
// (identity and observability).
// idPrefix MUST be unique per test: ui_worker_expanded_parents is real server-side state
// (savePref/loadPrefs against the one shared dev server, per playwright.config.js's
// `workers: 1`), so two tests reusing the same parent id would leak one test's toggle into
// the next.
function seedCodexLeadWorkers(page, { idPrefix = 'wp6', terminal = false, failed = false } = {}) {
  return page.evaluate(({ idPrefix, terminal, failed }) => {
    const now = Date.now();
    const area = document.getElementById('terminal-area');
    const parentId = idPrefix + '-parent';
    const workerAId = idPrefix + '-worker-a';
    const workerBId = idPrefix + '-worker-b';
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
    // A Codex-lead fixture -- the parent IS the CTM session id, a plain
    // agentType: 'codex' lead session, not any provider thread-lineage row.
    addSession(parentId, { label: 'Codex delegation campaign', cmd: 'codex', agentType: 'codex' });
    addSession(workerAId, {
      label: 'Fix the flaky test', cmd: 'claude', agentType: 'claude',
      agentRole: 'worker', parentAgentSessionId: parentId, model_selected: 'claude-sonnet-5',
      ...(failed ? { worker_failure: { source: 'exit', class: 'terminal', message: 'worker exited 1' } } : {}),
    });
    addSession(workerBId, {
      label: 'Update the changelog', cmd: 'codex', agentType: 'codex',
      agentRole: 'worker', parentAgentSessionId: parentId, model_selected: 'gpt-5-codex',
    });
    if (terminal) {
      state.sessions.get(workerAId)._exited = true;
      state.sessions.get(workerBId)._exited = true;
      // The server's workerTerminal stamp is the sole terminal signal.
      state.sessions.get(workerAId).meta.workerTerminal = true;
      state.sessions.get(workerBId).meta.workerTerminal = true;
    }
    state.tabOrder = [parentId, workerAId, workerBId];
    state.activeTab = parentId;
    renderSessionList(true);
    renderTabs(true);
    return { parentId, workerAId, workerBId };
  }, { idPrefix, terminal, failed });
}

// A group's non-failed terminal kids fold behind ONE "N done" sub-toggle, collapsed by
// default, so those rows are not in the DOM until BOTH the group toggle and that sub-toggle are
// open. Opening both is the single "show me this group's rows" gesture every row-clicking test needs.
async function expandWorkerGroupFolds(page, parentId) {
  const toggle = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const fold = page.locator(`#session-list .worker-done-fold[data-parent-id="done:${parentId}"]`);
  if (await fold.count()) {
    if (await fold.getAttribute('aria-expanded') !== 'true') await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
  }
}

module.exports = {
  revealSessionsSidebar,
  seedCodexLeadWorkers,
  expandWorkerGroupFolds,
};
