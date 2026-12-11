// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('approval intervention chrome', () => {
  test('Pending attention renders one toolbar Review action and never an xterm overlay', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const sessionId = 'attention-pending-session';
      const container = document.createElement('div');
      container.id = `term-${sessionId}`;
      container.className = 'term-container active';
      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      xterm.textContent = 'native provider prompt remains visible';
      container.append(toolbar, xterm);
      document.body.appendChild(container);
      window._ctmState.sessions.set(sessionId, {
        id: sessionId, container, meta: { label: 'approval demo', cmd: 'codex' },
      });
      let openedGroup = null;
      const originalOpenReview = window.escOpenReview;
      window.escOpenReview = async (groupKey) => { openedGroup = groupKey; return { found: true }; };
      try {
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 1,
          state: {
            kind: 'pending_review', state: 'waiting', actionSurface: 'pending',
            label: 'apply_patch', groupKey: 'group-1', actionable: false,
          },
        });
        const chip = container.querySelector('.session-intervention-chip');
        const status = chip?.querySelector('[role="status"]');
        const button = chip?.querySelector('button');
        button?.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        return {
          chipCount: container.querySelectorAll('.session-intervention-chip').length,
          overlayCount: container.querySelectorAll('.session-approval-banner').length,
          buttonCount: chip?.querySelectorAll('button').length || 0,
          statusContainsButton: !!status?.querySelector('button'),
          text: chip?.textContent || '',
          openedGroup,
          xtermText: xterm.textContent,
        };
      } finally {
        window.escOpenReview = originalOpenReview;
        window._ctmState.sessions.delete(sessionId);
        container.remove();
      }
    });
    expect(result).toEqual({
      chipCount: 1,
      overlayCount: 0,
      buttonCount: 1,
      statusContainsButton: false,
      text: expect.stringContaining('Needs review'),
      openedGroup: 'group-1',
      xtermText: 'native provider prompt remains visible',
    });
  });

  test('live native pending review re-evaluates in place and waits for authoritative attention', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(async () => {
      const sessionId = 'attention-reevaluate-session';
      const container = document.createElement('div');
      container.id = `term-${sessionId}`;
      container.className = 'term-container active';
      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      container.appendChild(toolbar);
      document.body.appendChild(container);
      window._ctmState.sessions.set(sessionId, { id: sessionId, container, meta: { cmd: 'claude' } });
      const originalFetch = window.fetch;
      let requests = 0;
      window.fetch = async () => {
        requests += 1;
        return { json: async () => ({ ok: true, state: 'accepted' }) };
      };
      try {
        window.onApprovalAttention({ type: 'approval-attention', id: sessionId, seq: 1, state: {
          kind: 'pending_review', state: 'waiting', actionSurface: 'pending',
          label: '<unsafe label>', detail: 'Legacy raw-text match; review evidence only.',
          requestId: 'shadow:review:1', groupKey: 'group-1', actions: ['reevaluate'], actionable: false,
        } });
        const button = container.querySelector('[data-action="reevaluate"]');
        button.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        return {
          requests,
          chipCount: container.querySelectorAll('.session-intervention-chip').length,
          overlayCount: container.querySelectorAll('.session-approval-banner').length,
          buttonDisabled: button.disabled,
          buttonCount: container.querySelectorAll('.session-intervention-action').length,
          text: container.querySelector('.session-intervention-chip').textContent,
          htmlContainsInjectedTag: container.querySelector('.session-intervention-chip').innerHTML.includes('<unsafe label>'),
        };
      } finally {
        window.fetch = originalFetch;
        window._ctmState.sessions.delete(sessionId);
        container.remove();
      }
    });
    expect(result.requests).toBe(1);
    expect(result.chipCount).toBe(1);
    expect(result.overlayCount).toBe(0);
    expect(result.buttonDisabled).toBe(false);
    expect(result.buttonCount).toBe(2);
    expect(result.text).toContain('Legacy raw-text match; review evidence only.');
    expect(result.htmlContainsInjectedTag).toBe(false);
  });

  test('verified recovery opens an explicit dialog and stale frames cannot resurrect it', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(() => {
      const sessionId = 'attention-recovery-session';
      const container = document.createElement('div');
      container.id = `term-${sessionId}`;
      container.className = 'term-container active';
      const toolbar = document.createElement('div');
      toolbar.className = 'session-toolbar';
      container.appendChild(toolbar);
      document.body.appendChild(container);
      window._ctmState.sessions.set(sessionId, {
        id: sessionId, container, meta: { label: 'recovery demo', cmd: 'codex' },
      });
      try {
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 7,
          state: {
            kind: 'recovered', state: 'verified', actionSurface: 'recovery',
            label: 'Recovered Codex approval prompt', requestId: `shadow:${sessionId}:${'a'.repeat(32)}`,
            interactionId: 'interaction-1', actionable: true,
          },
        });
        container.querySelector('.session-intervention-chip button')?.click();
        const dialog = document.querySelector('.session-recovery-dialog');
        const before = {
          open: !!dialog?.open,
          allow: dialog?.querySelectorAll('[data-recovery-decision="allow"]').length || 0,
          deny: dialog?.querySelectorAll('[data-recovery-decision="deny"]').length || 0,
          statusContainsButton: !!dialog?.querySelector('[role="status"] button'),
        };
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 8,
          state: {
            kind: 'recovered', state: 'verified', actionSurface: 'recovery',
            label: 'New recovered request', requestId: `shadow:${sessionId}:${'b'.repeat(32)}`,
            interactionId: 'interaction-2', actionable: true,
          },
        });
        const replacedDialogOpen = !!document.querySelector('.session-recovery-dialog')?.open;
        window.onApprovalAttention({ type: 'approval-attention', id: sessionId, seq: 9, state: null });
        window.onApprovalAttention({
          type: 'approval-attention', id: sessionId, seq: 8,
          state: { kind: 'recovered', state: 'verified', actionSurface: 'recovery', requestId: 'late', actionable: true },
        });
        return {
          before,
          replacedDialogOpen,
          chipAfter: container.querySelectorAll('.session-intervention-chip').length,
          dialogOpenAfter: !!document.querySelector('.session-recovery-dialog')?.open,
        };
      } finally {
        window._ctmState.sessions.delete(sessionId);
        container.remove();
        document.querySelector('.session-recovery-dialog')?.remove();
      }
    });
    expect(result.before).toEqual({ open: true, allow: 1, deny: 1, statusContainsButton: false });
    expect(result.replacedDialogOpen).toBe(false);
    expect(result.chipAfter).toBe(0);
    expect(result.dialogOpenAfter).toBe(false);
  });
});
