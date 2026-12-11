'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  switchTab,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('renderer-local WebGL fallback', () => {
  test.beforeEach(async ({ page }) => {
    // Test implementation hook (intentionally absent until that work lands): the isolated
    // render server already sets CTM_TEST_DIAGNOSTICS=1. It must expose a read-only
    // `window.__CTM_RENDER_TEST__ === true` boot fact only for that server, and runtime-02's
    // `_hasHardwareTerminalWebgl` may accept SwiftShader only when BOTH that fact and this
    // per-test opt-in are true. No hostname/localStorage/environment heuristic is acceptable.
    // Until production adds that narrow hook, the capability assertion below fails with the
    // renderer/canvas evidence instead of permanently skipping this regression test.
    await page.addInitScript(() => {
      window.__CTM_RENDER_TEST_ALLOW_SOFTWARE_WEBGL__ = true;
    });
    await openCTM(page);
  });

  test('a lost active WebGL context falls back to Canvas without replacing either terminal or disturbing its sibling', async ({ page }) => {
    test.setTimeout(60_000);
    const targetMarker = '===LOCAL_RENDERER_TARGET===';
    const siblingMarker = '===LOCAL_RENDERER_SIBLING===';
    const keepAlive = (marker) => ['-e',
      `process.stdout.write('${marker}\\n'); setInterval(() => {}, 60_000);`];
    const targetId = await createSession(page, 'node', keepAlive(targetMarker), { readyText: targetMarker });
    const siblingId = await createSession(page, 'node', keepAlive(siblingMarker), { readyText: siblingMarker });
    await switchTab(page, targetId);

    // The normal isolated renderer is SwiftShader. Do not fake CTM renderer fields or dispatch
    // a synthetic context event: require the actual addon canvas and its real loss extension.
    // No deadline: expect.poll falls back to the config's expect.timeout (60 000,
    // tests/rendering/playwright.config.js), no shorter than the 15 s literal it replaces, and
    // this test's own hang guard is the only bound.
    await expect.poll(() => page.evaluate((id) => {
      const session = window._ctmState?.sessions.get(id);
      const canvases = Array.from(session?.container?.querySelectorAll('.xterm-screen canvas') || []);
      const row = canvases.map((canvas) => {
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
          || canvas.getContext('experimental-webgl');
        const debug = gl?.getExtension('WEBGL_debug_renderer_info');
        const renderer = gl
          ? (debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER))
          : '';
        return {
          hasContext: !!gl,
          hasLossExtension: !!gl?.getExtension('WEBGL_lose_context'),
          renderer: String(renderer || ''),
        };
      });
      return {
        ready: !!session?.term && !!session?._webglAddon && session?._rendererMode === 'webgl'
          && row.some((canvas) => canvas.hasLossExtension),
        renderTestOverride: window.__CTM_RENDER_TEST_ALLOW_SOFTWARE_WEBGL__ === true,
        renderTestServer: window.__CTM_RENDER_TEST__ === true,
        mode: session?._rendererMode || '',
        addon: !!session?._webglAddon,
        canvases: row,
      };
    }, targetId), {
      message: 'renderer-local fallback requires a real xterm WebGL canvas; see the implementation hook comment',
    }).toMatchObject({ ready: true, renderTestOverride: true, renderTestServer: true });

    await page.evaluate(({ targetId: target, siblingId: sibling }) => {
      const state = window._ctmState;
      const targetSession = state.sessions.get(target);
      const siblingSession = state.sessions.get(sibling);
      window.__rendererLocalFallbackIdentity = {
        targetTerm: targetSession.term,
        targetBuffer: targetSession.term.buffer.active,
        siblingTerm: siblingSession.term,
        siblingBuffer: siblingSession.term.buffer.active,
        siblingMode: siblingSession._rendererMode,
        socket: state.ws,
        href: location.href,
        fontSize: targetSession.term.options.fontSize,
        fitCalls: 0,
      };
      const originalFit = window._fitTerminalPreservingViewport;
      window._fitTerminalPreservingViewport = function rendererFallbackFitProbe(...args) {
        window.__rendererLocalFallbackIdentity.fitCalls += 1;
        return originalFit.apply(this, args);
      };

      const canvas = Array.from(targetSession.container.querySelectorAll('.xterm-screen canvas'))
        .find((candidate) => {
          const gl = candidate.getContext('webgl2') || candidate.getContext('webgl')
            || candidate.getContext('experimental-webgl');
          return !!gl?.getExtension('WEBGL_lose_context');
        });
      if (!canvas) throw new Error('xterm WebGL canvas with WEBGL_lose_context is required');
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
        || canvas.getContext('experimental-webgl');
      const loss = gl.getExtension('WEBGL_lose_context');
      if (!loss) throw new Error('WEBGL_lose_context disappeared before loss injection');
      loss.loseContext();
      window.__rendererLocalFallbackLoss = {
        renderer: String(gl.getParameter(gl.RENDERER) || ''),
        targetModeImmediatelyAfterLoss: targetSession._rendererMode,
      };
    }, { targetId, siblingId });

    // The fallback itself is the causal barrier for the "disturbs neither terminal" assertions
    // below: nothing else is read until the target has actually switched renderer. No deadline --
    // waitForFunction falls back to the unset actionTimeout (0 = the test lifetime), no shorter
    // than the 5 s literal it replaces.
    await page.waitForFunction((id) => {
      const session = window._ctmState?.sessions.get(id);
      return session?._rendererMode === 'canvas' && !session?._webglAddon;
    }, targetId);
    const result = await page.evaluate(({ targetId: target, siblingId: sibling }) => {
      const state = window._ctmState;
      const targetSession = state.sessions.get(target);
      const siblingSession = state.sessions.get(sibling);
      const before = window.__rendererLocalFallbackIdentity;
      return {
        loss: window.__rendererLocalFallbackLoss,
        activeTab: state.activeTab,
        sameSocket: state.ws === before.socket,
        sameHref: location.href === before.href,
        target: {
          sameTerm: targetSession.term === before.targetTerm,
          sameBuffer: targetSession.term.buffer.active === before.targetBuffer,
          mode: targetSession._rendererMode,
          webgl: !!targetSession._webglAddon,
          sameFontSize: targetSession.term.options.fontSize === before.fontSize,
          fitCalls: before.fitCalls,
          text: Array.from({ length: targetSession.term.buffer.active.length }, (_, row) => (
            targetSession.term.buffer.active.getLine(row)?.translateToString(true) || ''
          )).join('\n'),
        },
        sibling: {
          sameTerm: siblingSession.term === before.siblingTerm,
          sameBuffer: siblingSession.term.buffer.active === before.siblingBuffer,
          modeUnchanged: siblingSession._rendererMode === before.siblingMode,
          text: Array.from({ length: siblingSession.term.buffer.active.length }, (_, row) => (
            siblingSession.term.buffer.active.getLine(row)?.translateToString(true) || ''
          )).join('\n'),
        },
      };
    }, { targetId, siblingId });

    expect(result.loss, JSON.stringify(result)).toBeTruthy();
    expect(result.activeTab, JSON.stringify(result)).toBe(targetId);
    expect(result.sameSocket, JSON.stringify(result)).toBe(true);
    expect(result.sameHref, JSON.stringify(result)).toBe(true);
    expect(result.target, JSON.stringify(result)).toMatchObject({
      sameTerm: true, sameBuffer: true, mode: 'canvas', webgl: false, sameFontSize: true, fitCalls: 0,
    });
    expect(result.target.text, JSON.stringify(result)).toContain(targetMarker);
    expect(result.sibling, JSON.stringify(result)).toMatchObject({ sameTerm: true, sameBuffer: true, modeUnchanged: true });
    expect(result.sibling.text, JSON.stringify(result)).toContain(siblingMarker);
  });
});
