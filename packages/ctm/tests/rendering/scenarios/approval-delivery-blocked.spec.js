// @ts-check
// The delivery_blocked chip is visible on both a background tab and the
// focused tab, renders the three actions (approve_now/retry/pause_auto),
// and each action posts to POST /api/approvals/:approvalId/action with the
// right body. Follows the same window.onApprovalAttention + DOM-inspection
// pattern as the sibling approval-intervention-chip.spec.js scenario (no
// live PTY/provider needed to prove the client-side contract).
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function makeContainer(sessionId, { active }) {
  const container = document.createElement('div');
  container.id = `term-${sessionId}`;
  container.className = active ? 'term-container active' : 'term-container';
  const toolbar = document.createElement('div');
  toolbar.className = 'session-toolbar';
  toolbar.dataset.sessionId = sessionId;
  container.appendChild(toolbar);
  document.body.appendChild(container);
  return container;
}

test.describe('delivery_blocked chip', () => {
  test('keeps a released same-prompt warning without stale approval controls', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(() => {
      const sessionId = 'delivery-blocked-released';
      const container = document.createElement('div');
      container.id = `term-${sessionId}`;
      container.className = 'term-container active';
      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      container.appendChild(toolbar);
      document.body.appendChild(container);
      window._ctmState.sessions.set(sessionId, {
        id: sessionId, container, meta: { label: 'released demo', cmd: 'codex' },
      });

      const read = () => {
        const chip = container.querySelector('.session-intervention-chip');
        return {
          text: chip?.querySelector('[role="status"]')?.textContent || '',
          buttonCount: chip?.querySelectorAll('button').length || 0,
          actionCount: chip?.querySelectorAll('.session-intervention-actions').length || 0,
          chipCount: container.querySelectorAll('.session-intervention-chip').length,
        };
      };
      const frame = (requestId, actionable, actions) => ({
        kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
        reasonCode: 'approval_budget_exhausted', label: 'apply_patch',
        requestId, groupKey: 'same-provider-prompt', actionable, actions,
      });

      try {
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 1,
          state: frame('approval-old', true, ['approve_now', 'retry', 'pause_auto']),
        });
        const pending = read();
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 2,
          state: frame('', false, []),
        });
        const released = read();
        // An out-of-order frame must not resurrect the released request.
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 1,
          state: frame('approval-old', true, ['approve_now']),
        });
        const afterStale = read();
        window.onApprovalAttention({ type: 'approval-attention', id: sessionId, seq: 3, state: null });
        return { pending, released, afterStale, cleared: read() };
      } finally {
        window._ctmState.sessions.delete(sessionId);
        container.remove();
      }
    });

    expect(result.pending.buttonCount).toBe(3);
    expect(result.released.chipCount).toBe(1);
    expect(result.released.text).toContain('Auto-approve could not deliver:');
    expect(result.released.text).toBe(result.pending.text);
    expect(result.released.buttonCount).toBe(0);
    expect(result.released.actionCount).toBe(0);
    expect(result.afterStale).toEqual(result.released);
    expect(result.cleared.chipCount).toBe(0);
  });

  test('renders on a background tab and the focused tab with three actions and the reason copy', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const focusedId = 'delivery-blocked-focused';
      const backgroundId = 'delivery-blocked-background';
      const focusedContainer = document.createElement('div');
      focusedContainer.id = `term-${focusedId}`;
      focusedContainer.className = 'term-container active';
      const focusedToolbar = document.createElement('div');
      focusedToolbar.className = 'session-toolbar';
      focusedContainer.appendChild(focusedToolbar);
      document.body.appendChild(focusedContainer);

      const backgroundContainer = document.createElement('div');
      backgroundContainer.id = `term-${backgroundId}`;
      backgroundContainer.className = 'term-container'; // no "active" — background tab
      const backgroundToolbar = document.createElement('div');
      backgroundToolbar.className = 'session-toolbar';
      backgroundContainer.appendChild(backgroundToolbar);
      document.body.appendChild(backgroundContainer);

      window._ctmState.sessions.set(focusedId, {
        id: focusedId, container: focusedContainer, meta: { label: 'focused demo', cmd: 'codex' },
      });
      window._ctmState.sessions.set(backgroundId, {
        id: backgroundId, container: backgroundContainer, meta: { label: 'background demo', cmd: 'codex' },
      });

      const frame = (requestId) => ({
        kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
        reasonCode: 'host_contract_mismatch', label: 'apply_patch',
        requestId, groupKey: 'fp-1', actionable: true,
        actions: ['approve_now', 'retry', 'pause_auto'],
      });

      try {
        window.onApprovalAttention({ type: 'approval-attention', id: focusedId, seq: 1, state: frame('approval-focused-1') });
        window.onApprovalAttention({ type: 'approval-attention', id: backgroundId, seq: 1, state: frame('approval-bg-1') });

        const read = (container) => {
          const chip = container.querySelector('.session-intervention-chip');
          const buttons = [...(chip?.querySelectorAll('button') || [])].map(b => b.dataset.action);
          return {
            chipCount: container.querySelectorAll('.session-intervention-chip').length,
            text: chip?.textContent || '',
            buttons,
          };
        };
        return { focused: read(focusedContainer), background: read(backgroundContainer) };
      } finally {
        window._ctmState.sessions.delete(focusedId);
        window._ctmState.sessions.delete(backgroundId);
        focusedContainer.remove();
        backgroundContainer.remove();
      }
    });

    for (const key of ['focused', 'background']) {
      expect(result[key].chipCount, key).toBe(1);
      expect(result[key].text, key).toContain('Auto-approve could not deliver: session host runs an older CTM build — resume the session');
      expect(result[key].buttons, key).toEqual(['approve_now', 'retry', 'pause_auto']);
    }
  });

  test('approve_now, retry, and pause_auto each POST to /api/approvals/:approvalId/action with the right body', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const sessionId = 'delivery-blocked-actions';
      const container = document.createElement('div');
      container.id = `term-${sessionId}`;
      container.className = 'term-container active';
      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      container.appendChild(toolbar);
      document.body.appendChild(container);
      window._ctmState.sessions.set(sessionId, {
        id: sessionId, container, meta: { label: 'actions demo', cmd: 'codex' },
      });

      const requestId = 'approval-actions-1';
      const calls = [];
      let recordClickPost = null;
      const originalFetch = window.fetch;
      window.fetch = async (url, init) => {
        if (!String(url).includes(`/api/approvals/${requestId}/action`)) return originalFetch(url, init);
        const body = init?.body ? JSON.parse(init.body) : null;
        calls.push({ url: String(url), method: init?.method, body });
        const posted = recordClickPost;
        recordClickPost = null;
        posted?.();
        return { json: async () => ({ ok: true, action: body?.action, seq: calls.length }) };
      };

      try {
        const unrelated = await window.fetch('/api/health');
        if (!(unrelated instanceof Response)) throw new Error('unrelated fetch was intercepted');
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 1,
          state: {
            kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
            reasonCode: 'transition_unverified', label: 'apply_patch',
            requestId, groupKey: 'fp-actions', actionable: true,
            actions: ['approve_now', 'retry', 'pause_auto'],
          },
        });

        for (const actionName of ['approve_now', 'retry', 'pause_auto']) {
          // Re-publish the same frame between clicks — the previous click's
          // handler cleared it optimistically once its stubbed fetch resolved.
          window.onApprovalAttention({
            type: 'approval-attention', id: sessionId, seq: calls.length + 10,
            state: {
              kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
              reasonCode: 'transition_unverified', label: 'apply_patch',
              requestId, groupKey: 'fp-actions', actionable: true,
              actions: ['approve_now', 'retry', 'pause_auto'],
            },
          });
          const button = container.querySelector(`.session-intervention-action[data-action="${actionName}"]`);
          // The click's own POST is the state it produces: the handler issues it through the
          // stubbed fetch inside click(), so awaiting that request orders the next iteration
          // (no timer, no yield).
          const clickedPost = new Promise((resolve) => { recordClickPost = resolve; });
          button?.click();
          await clickedPost;
        }
        return calls;
      } finally {
        window.fetch = originalFetch;
        window._ctmState.sessions.delete(sessionId);
        container.remove();
      }
    });

    expect(result).toHaveLength(3);
    for (const [i, actionName] of ['approve_now', 'retry', 'pause_auto'].entries()) {
      expect(result[i].url).toContain('/api/approvals/approval-actions-1/action');
      expect(result[i].method).toBe('POST');
      expect(result[i].body).toEqual({ action: actionName, session_id: 'delivery-blocked-actions' });
    }
  });
});
