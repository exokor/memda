// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Approval decision toasts', () => {
  test('approved decisions clear stale needs-approval wait toasts', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const sessionId = 'approval-wait-toast-session';
      const originalActiveTab = window._ctmState.activeTab;
      const originalInvalidatePromptScanCacheForSession = window.invalidatePromptScanCacheForSession;
      const originalScanPromptLines = window.scanPromptLines;
      const originalPlayNotificationSound = window.playNotificationSound;
      window._ctmState.sessions.set(sessionId, {
        id: sessionId,
        meta: { label: 'models', cmd: 'claude' },
      });
      window._ctmState.activeTab = 'overview';

      const snapshotToasts = () => Array.from(document.querySelectorAll('#toast-container .toast')).map((el) => ({
        key: el.dataset.toastKey || '',
        kind: el.dataset.toastKind || '',
        sessionId: el.dataset.toastSessionId || '',
        hidden: el.classList.contains('hide'),
        text: el.textContent || '',
      }));

      // showToast() -> toast() appends the toast node to #toast-container synchronously
      // (public/index.html:35898, public/js/core/02-toast.js:59) and the surface only paints it on the
      // next owner frame. Wait on the state the assertions below read -- the toast key itself -- through
      // paints (the double-rAF barrier helpers/terminal-helpers.js:71 uses), never a fixed sleep.
      const waitForToast = (wanted) => new Promise((resolve) => {
        const tick = () => (snapshotToasts().some(wanted) ? resolve() : requestAnimationFrame(tick));
        tick();
      });

      try {
        window.invalidatePromptScanCacheForSession = () => {};
        window.scanPromptLines = () => {};
        window.playNotificationSound = () => {};
        window.onWaitingForInput({
          type: 'waiting-for-input',
          id: sessionId,
          reason: 'approval',
          label: 'Bash command',
          snippet: 'Bash command',
          fingerprint: 'approval:test-stale-toast',
          liveConfirmed: true,
          timestamp: Date.now(),
        });
        await waitForToast((toast) => toast.key === 'session-wait:approval:approval-wait-toast-session');
        const afterWait = snapshotToasts();

        window.onApprovalDecision({
          type: 'approval-decision',
          sessionId,
          decision: 'approved',
          decidedBy: 'ai',
          label: 'Bash command',
          fingerprint: 'approval:test-stale-toast',
          reasoning: 'Safe local operation.',
          riskLevel: 'medium',
        });
        // Poll for the real condition (stale toast retired, decision toast shown)
        // instead of a blind sleep — each poll tick is well under 250ms.
        await new Promise((resolve) => {
          const deadline = Date.now() + 2000;
          const tick = () => {
            const toasts = snapshotToasts();
            const staleGone = !toasts.some(t => t.key === 'session-wait:approval:approval-wait-toast-session');
            const decisionShown = toasts.some(t => t.key.startsWith('approval-decision:approval-wait-toast-session'));
            if ((staleGone && decisionShown) || Date.now() > deadline) return resolve();
            setTimeout(tick, 40);
          };
          tick();
        });
        const afterApproved = snapshotToasts();
        const session = window._ctmState.sessions.get(sessionId);
        return {
          afterWait,
          afterApproved,
          waitingForInput: !!session?._waitingForInput,
        };
      } finally {
        window.invalidatePromptScanCacheForSession = originalInvalidatePromptScanCacheForSession;
        window.scanPromptLines = originalScanPromptLines;
        window.playNotificationSound = originalPlayNotificationSound;
        window._ctmState.activeTab = originalActiveTab;
        window.clearSessionApprovalAttention(sessionId);
        window.clearSessionWaitingToasts(sessionId);
        window.clearSessionToasts(sessionId);
        window._ctmState.sessions.delete(sessionId);
      }
    });

    expect(result.afterWait.some(toast => toast.key === 'session-wait:approval:approval-wait-toast-session')).toBe(true);
    expect(result.afterApproved.some(toast => toast.key === 'session-wait:approval:approval-wait-toast-session')).toBe(false);
    expect(result.afterApproved.some(toast => toast.key.startsWith('approval-decision:approval-wait-toast-session'))).toBe(true);
    expect(result.waitingForInput).toBe(false);
  });

  test('approved decisions remain visible but rate-limited while the user is viewing that session', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const sessionId = 'approval-active-toast-session';
      const originalActiveTab = window._ctmState.activeTab;
      window._ctmState.sessions.set(sessionId, {
        id: sessionId,
        _waitingForInput: true,
        _waitingReason: 'approval',
        meta: { label: 'models', cmd: 'claude' },
      });
      window._ctmState.activeTab = sessionId;

      try {
        window.onApprovalDecision({
          type: 'approval-decision',
          sessionId,
          decision: 'approved',
          decidedBy: 'ai',
          label: 'Bash command',
          fingerprint: 'approval:test-active-session',
          reasoning: 'Safe local operation.',
          riskLevel: 'medium',
        });
        await new Promise((resolve) => {
          // Same barrier as the stale-toast case above: the focused approval toast is appended
          // synchronously (public/index.html:35898), so wait on the node the assertions read through
          // paints instead of a fixed sleep.
          const tick = () => (document.querySelector(
            `#toast-container .toast[data-toast-kind="approval-decision"][data-toast-session-id="${sessionId}"]`
          ) ? resolve() : requestAnimationFrame(tick));
          tick();
        });
        return Array.from(document.querySelectorAll('#toast-container .toast')).map((el) => ({
          key: el.dataset.toastKey || '',
          kind: el.dataset.toastKind || '',
          sessionId: el.dataset.toastSessionId || '',
          text: el.textContent || '',
        }));
      } finally {
        window._ctmState.activeTab = originalActiveTab;
        window.clearSessionApprovalAttention(sessionId);
        window.clearSessionToasts(sessionId);
        window._ctmState.sessions.delete(sessionId);
      }
    });

    const focused = result.filter(toast => toast.kind === 'approval-decision' && toast.sessionId === 'approval-active-toast-session');
    expect(focused).toHaveLength(1);
    expect(focused[0].key).toBe('approval-decision-focused:approval-active-toast-session:Bash command');
  });

  test('escalated decisions update pending review without a noisy toast', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const calls = [];
      const originalToast = window.showApprovalToast;
      const originalLoadAutoApprovals = window.loadAutoApprovals;
      let loadCalls = 0;

      window.showApprovalToast = (text, color, duration) => {
        calls.push({ text: String(text || ''), color: String(color || ''), duration });
      };
      window.loadAutoApprovals = () => {
        loadCalls += 1;
        return Promise.resolve();
      };
      window._ctmState.sessions.set('approval-toast-session', {
        id: 'approval-toast-session',
        meta: { label: 'models' },
      });

      try {
        window.onApprovalDecision({
          type: 'approval-decision',
          sessionId: 'approval-toast-session',
          decision: 'escalated',
          decidedBy: 'verifier',
          label: 'Bash command',
          reasoning: 'This command launches a headless browser and needs review.',
          riskLevel: 'medium',
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        const afterEscalated = { calls: calls.slice(), loadCalls };

        window.onApprovalDecision({
          type: 'approval-decision',
          sessionId: 'approval-toast-session',
          decision: 'approved',
          decidedBy: 'ai',
          label: 'Bash command',
          reasoning: 'Safe local operation.',
          riskLevel: 'medium',
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        return { afterEscalated, calls, loadCalls };
      } finally {
        window.showApprovalToast = originalToast;
        window.loadAutoApprovals = originalLoadAutoApprovals;
        window._ctmState.sessions.delete('approval-toast-session');
      }
    });

    expect(result.afterEscalated.calls).toEqual([]);
    expect(result.afterEscalated.loadCalls).toBe(1);
    expect(result.calls.some(call => call.text.includes('Auto Approved: Bash command'))).toBe(true);
    expect(result.calls.some(call => call.text.includes('Needs Review: Bash command'))).toBe(false);
  });
});

test.describe('Desktop wait-surface semantics', () => {
  test('choice waits do not render the approval banner or approval actions', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const sessionId = 'choice-wait-surface-session';
      const container = document.createElement('div');
      const originalInvalidatePromptScanCacheForSession = window.invalidatePromptScanCacheForSession;
      const originalScanPromptLines = window.scanPromptLines;
      container.id = 'term-' + sessionId;
      container.style.position = 'relative';
      document.body.appendChild(container);
      window._ctmState.sessions.set(sessionId, {
        id: sessionId,
        meta: { label: 'choice demo', cmd: 'claude' },
      });
      window._ctmState.activeTab = sessionId;

      try {
        // This regression only needs the wait-surface branch. Prompt rescanning
        // expects a real xterm buffer, which this synthetic session does not own.
        window.invalidatePromptScanCacheForSession = () => {};
        window.scanPromptLines = () => {};
        window.onWaitingForInput({
          type: 'waiting-for-input',
          id: sessionId,
          reason: 'choice',
          label: 'Where should the fix live?',
          snippet: 'Where should the fix live?',
          fingerprint: 'choice:test-choice',
          liveConfirmed: true,
          timestamp: Date.now(),
        });
        // onWaitingForInput's banner/wait-surface handling is fully synchronous
        // (no fetch/async work touches this DOM for a session with no .term);
        // two macrotask ticks are enough to flush anything queued, so this no
        // longer needs a multi-second blind sleep to "prove" the absence.
        await new Promise(resolve => setTimeout(resolve, 0));
        await new Promise(resolve => setTimeout(resolve, 0));
        const banner = container.querySelector('.session-approval-banner');
        return {
          bannerExists: !!banner,
          display: banner ? getComputedStyle(banner).display : '',
          text: banner ? banner.textContent : '',
          approveCount: container.querySelectorAll('.sab-approve').length,
          denyCount: container.querySelectorAll('.sab-deny').length,
        };
      } finally {
        window.invalidatePromptScanCacheForSession = originalInvalidatePromptScanCacheForSession;
        window.scanPromptLines = originalScanPromptLines;
        window.clearSessionApprovalAttention(sessionId);
        window._ctmState.sessions.delete(sessionId);
        container.remove();
      }
    });

    expect(result.bannerExists ? result.display : 'none').toBe('none');
    expect(result.text).not.toContain('Approval needed');
    expect(result.approveCount).toBe(0);
    expect(result.denyCount).toBe(0);
  });

  test('approval waits keep native terminal ownership and do not render a duplicate overlay', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const sessionId = 'approval-wait-surface-session';
      const container = document.createElement('div');
      container.id = 'term-' + sessionId;
      container.style.position = 'relative';
      document.body.appendChild(container);
      window._ctmState.sessions.set(sessionId, {
        id: sessionId,
        _waitingForInput: true,
        _waitingReason: 'approval',
        meta: { label: 'approval demo', cmd: 'claude' },
      });

      const originalInvalidatePromptScanCacheForSession = window.invalidatePromptScanCacheForSession;
      const originalScanPromptLines = window.scanPromptLines;
      const originalFetch = window.fetch;
      try {
        // This synthetic session has no xterm buffer. The behavior under test is the
        // wait-surface projection, not prompt-history scanning.
        window.invalidatePromptScanCacheForSession = () => {};
        window.scanPromptLines = () => {};
        window.fetch = async (input, init) => {
          const url = String(input || '');
          if (url.includes('/api/runtime/approvals?')) {
            return new Response(JSON.stringify({
              ok: true,
              approvals: [{
                approval_id: 'shadow:server-epoch:42:occurrence-hash',
                status: 'pending',
                tool_name: 'Bash command',
                metadata: { liveConfirmed: true },
              }],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return originalFetch(input, init);
        };
        window.onWaitingForInput({
          type: 'waiting-for-input',
          id: sessionId,
          reason: 'approval',
          label: 'Bash command',
          snippet: 'Bash command',
          fingerprint: 'approval:test-approval',
          liveConfirmed: true,
          timestamp: Date.now(),
        });
        // Same rationale as the choice-wait case above: this handler and the
        // mocked '/api/runtime/approvals' route (unreferenced by any live code
        // path today) do no async DOM work here, so two macrotask ticks are
        // enough to flush anything queued instead of a multi-second sleep.
        await new Promise(resolve => setTimeout(resolve, 0));
        await new Promise(resolve => setTimeout(resolve, 0));
        const banner = container.querySelector('.session-approval-banner');
        return {
          waiting: window._ctmState.sessions.get(sessionId)?._waitingForInput,
          waitingReason: window._ctmState.sessions.get(sessionId)?._waitingReason,
          display: banner ? getComputedStyle(banner).display : '',
          text: banner ? banner.textContent : '',
          approveCount: container.querySelectorAll('.sab-approve').length,
          denyCount: container.querySelectorAll('.sab-deny').length,
          reviewCount: container.querySelectorAll('.sab-review').length,
        };
      } finally {
        window.invalidatePromptScanCacheForSession = originalInvalidatePromptScanCacheForSession;
        window.scanPromptLines = originalScanPromptLines;
        window.fetch = originalFetch;
        window.clearWaitingState(sessionId, { markInput: false });
        window._ctmState.sessions.delete(sessionId);
        container.remove();
      }
    });

    expect(result.waiting).toBe(true);
    expect(result.waitingReason).toBe('approval');
    expect(result.display || 'none').toBe('none');
    expect(result.text).not.toContain('Approval needed');
    expect(result.approveCount).toBe(0);
    expect(result.denyCount).toBe(0);
    expect(result.reviewCount).toBe(0);
  });
});
