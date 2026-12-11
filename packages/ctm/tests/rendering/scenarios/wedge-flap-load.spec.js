'use strict';

const { test, expect } = require('@playwright/test');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test('20 fps output survives fifty rapid hide/show cycles without reload escalation', async ({ page }) => {
  test.setTimeout(90_000);
  await page.context().addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class ObservableWorker extends NativeWorker {
      constructor(...args) {
        super(...args);
        if (String(args[0] || '').includes('client-health-worker.js')) {
          this.addEventListener('message', (event) => {
            if (event.data?.type !== 'heal-directive') return;
            const rows = JSON.parse(sessionStorage.getItem('ctm_flap_heal_directives') || '[]');
            rows.push(String(event.data.directive || ''));
            sessionStorage.setItem('ctm_flap_heal_directives', JSON.stringify(rows));
          });
        }
      }
    };
  });
  await openCTM(page);
  test.skip(await page.evaluate(() => window.CTM_STATE_SYNC !== true), 'state-sync is disabled');
  const sessionId = await createSession(page, 'node', [
    '-e',
    'let n=0; console.log("FLAP_LOAD_READY"); setInterval(()=>console.log("FLAP_TAIL_"+(++n)),50);',
  ], { cols: 120, rows: 32 });
  await waitForTerminalOutput(page, 'FLAP_LOAD_READY', { sessionId });
  const baselinePaint = await page.evaluate((id) => (
    Number(window._ctmState.sessions.get(id)?._paintLivenessAt || 0)
  ), sessionId);

  await page.evaluate(async () => {
    window.__ctmWedgeVisibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => window.__ctmWedgeVisibility,
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => window.__ctmWedgeVisibility !== 'visible',
    });
    // Replaces `await wait(20)`, a fixed pacing sleep: step the flap one pair of animation
    // frames at a time -- the ordered "next paint observed" event the sleep stood in for -- so
    // the cadence is load-independent. requestAnimationFrame still fires here because the page's
    // real visibility is untouched (only document.visibilityState is stubbed).
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (let i = 0; i < 50; i++) {
      window.__ctmWedgeVisibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      await nextFrame();
      window.__ctmWedgeVisibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await nextFrame();
    }
  });

  // No test-local deadline/poll interval. The wait is already on the asserted state (a
  // fresh paint after the flap storm); the 90 s test timeout is the hang guard (no shorter than
  // the removed 10 s).
  await page.waitForFunction(({ id, baseline }) => {
    const session = window._ctmState.sessions.get(id);
    return Number(session?._paintLivenessAt || 0) > baseline;
  }, { id: sessionId, baseline: baselinePaint });
  await waitForTerminalOutput(page, 'FLAP_TAIL_', { sessionId });

  const clientState = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    return {
      visibility: document.visibilityState,
      unproductive: Number(session?._stateSyncUnproductiveFrames || 0),
      paintAt: Number(session?._paintLivenessAt || 0),
    };
  }, sessionId);
  expect(clientState.visibility).toBe('visible');
  expect(clientState.paintAt).toBeGreaterThan(baselinePaint);
  const directives = await page.evaluate(() => JSON.parse(
    sessionStorage.getItem('ctm_flap_heal_directives') || '[]',
  ));
  expect(directives, `unexpected escalation: ${JSON.stringify(directives)}`).not.toContain('reload');
  expect(directives, `unexpected escalation: ${JSON.stringify(directives)}`).not.toContain('safe-mode');
  await expect(page.locator('#restart-banner')).not.toHaveClass(/active/);
});
