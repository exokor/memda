'use strict';

const { test, expect } = require('@playwright/test');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function setTestVisibility(page, state) {
  await page.evaluate((next) => {
    window.__ctmWedgeVisibility = next;
    if (!window.__ctmWedgeVisibilityInstalled) {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => window.__ctmWedgeVisibility,
      });
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => window.__ctmWedgeVisibility !== 'visible',
      });
      window.__ctmWedgeVisibilityInstalled = true;
    }
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('WebGL context loss while hidden reacquires and repaints on show', async ({ page }) => {
  test.setTimeout(45_000);
  await openCTM(page);
  const sessionId = await createSession(page, 'node', [
    '-e',
    'let n=0; console.log("CONTEXT_LOSS_READY"); setInterval(()=>console.log("GL_TAIL_"+(++n)),50);',
  ], { cols: 120, rows: 32 });
  await waitForTerminalOutput(page, 'CONTEXT_LOSS_READY', { sessionId });
  // Renderer-readiness EVENT, not a verdict: the WebGL addon is created
  // asynchronously after the terminal is built (runtime-02.js:836 requestIdleCallback with a
  // 200 ms retry). Wait for the readiness event -- addon present, or hardware WebGL genuinely
  // unavailable so no addon will ever arrive -- instead of an optional 10 s budget that was
  // silently swallowed. The test timeout (45 s, no shorter than the removed 10 s) is the hang
  // guard; the skip probe below still owns the verdict.
  await page.waitForFunction((id) => !_canUseHardwareTerminalWebgl()
    || !!window._ctmState.sessions.get(id)?._webglAddon, sessionId);

  const support = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const canvases = Array.from(session?.container?.querySelectorAll('canvas') || []);
    const hit = canvases.find((canvas) => {
      const gl = canvas.getContext('webgl2')
        || canvas.getContext('webgl')
        || canvas.getContext('experimental-webgl');
      return !!gl?.getExtension('WEBGL_lose_context');
    });
    return { available: !!(session?._webglAddon && hit), canvasCount: canvases.length };
  }, sessionId);
  test.skip(!support.available, `WebGL context-loss extension unavailable (${support.canvasCount} canvases)`);

  await page.evaluate(() => {
    const ws = window._ctmState.ws;
    const original = ws.send.bind(ws);
    window.__ctmWebglReports = [];
    ws.send = (payload) => {
      try {
        const msg = JSON.parse(String(payload));
        if (msg.type === 'client-diag' && msg.event === 'webgl-state') {
          window.__ctmWebglReports.push(msg.details || {});
        }
      } catch {}
      return original(payload);
    };
  });
  await setTestVisibility(page, 'hidden');
  const loss = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const canvases = Array.from(session.container.querySelectorAll('canvas'));
    const canvas = canvases.find((candidate) => {
      const context = candidate.getContext('webgl2')
        || candidate.getContext('webgl')
        || candidate.getContext('experimental-webgl');
      return !!context?.getExtension('WEBGL_lose_context');
    });
    const gl = canvas.getContext('webgl2')
      || canvas.getContext('webgl')
      || canvas.getContext('experimental-webgl');
    gl.getExtension('WEBGL_lose_context').loseContext();
    return { paintAt: Number(session._paintLivenessAt || 0) };
  }, sessionId);
  // Barrier (replaces a fixed 250 ms sleep). loseContext() queues a 'webglcontextlost'
  // event; the app's DOM backstop (public/index.html:10815-10825, capture phase) records it by
  // nulling the addon and setting _rendererContextLostPending, synchronously in that handler.
  // Wait for that ordered observation instead of a fixed delay, so the loss is guaranteed to
  // have landed while still hidden.
  await page.waitForFunction((id) => {
    const s = window._ctmState.sessions.get(id);
    return !!s && (!s._webglAddon || s._rendererContextLostPending === true);
  }, sessionId);
  await setTestVisibility(page, 'visible');

  // No test-local deadline. waitForFunction already waits on the exact asserted state
  // (a reacquired addon plus a fresh paint); the 45 s test timeout is the hang guard (no shorter
  // than the removed 10 s budget), so the deadline option is pure clock coupling.
  await page.waitForFunction(({ id, paintAt }) => {
    const session = window._ctmState.sessions.get(id);
    return !!session?._webglAddon && Number(session._paintLivenessAt || 0) > paintAt;
  }, { id: sessionId, paintAt: loss.paintAt });

  const result = await page.evaluate((id) => ({
    reports: window.__ctmWebglReports,
    hasWebgl: !!window._ctmState.sessions.get(id)?._webglAddon,
  }), sessionId);
  expect(result.hasWebgl).toBe(true);
  expect(result.reports.some((report) => ['visible', 'context-lost'].includes(report.reason))).toBe(true);
  await expect(page.locator('#restart-banner')).not.toHaveClass(/active/);
});
