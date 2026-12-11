const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('browser renderer performance lane', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.__CTM_RENDER_TEST_ALLOW_SOFTWARE_WEBGL__ = true;
    });
  });

  test('30 terminal surfaces keep a bounded renderer lane; timings are reported', async ({ page }) => {
    test.setTimeout(120_000);
    const hostFrameBaseline = await page.evaluate(async () => {
      const samples = [];
      for (let index = 0; index < 100; index += 1) {
        const startedAt = performance.now();
        await new Promise(resolve => requestAnimationFrame(() => {
          samples.push(performance.now() - startedAt);
          resolve();
        }));
      }
      samples.sort((a, b) => a - b);
      const percentile = pct => samples[Math.min(samples.length - 1, Math.ceil(samples.length * pct) - 1)];
      return { sampleCount: samples.length, p95Ms: percentile(0.95), p99Ms: percentile(0.99) };
    });
    await openCTM(page);
    const ctmFrameBaseline = await page.evaluate(async () => {
      const samples = [];
      for (let index = 0; index < 100; index += 1) {
        const startedAt = performance.now();
        await new Promise(resolve => requestAnimationFrame(() => {
          samples.push(performance.now() - startedAt);
          resolve();
        }));
      }
      samples.sort((a, b) => a - b);
      const percentile = pct => samples[Math.min(samples.length - 1, Math.ceil(samples.length * pct) - 1)];
      return { sampleCount: samples.length, p95Ms: percentile(0.95), p99Ms: percentile(0.99) };
    });
    const result = await page.evaluate(async () => {
      const previousActive = window._ctmState.activeTab;
      const ids = Array.from({ length: 30 }, (_, index) => `renderer-stress-${index}`);
      const activeId = ids[0];
      const longFrames = [];
      let longFrameObserver = null;
      try {
        longFrameObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            longFrames.push({
              duration: entry.duration,
              blockingDuration: entry.blockingDuration || 0,
              scripts: Array.from(entry.scripts || []).slice(0, 8).map(script => ({
                source: script.sourceURL || '',
                fn: script.sourceFunctionName || '',
                duration: script.duration || 0,
                invoker: script.invoker || '',
              })),
            });
          }
        });
        longFrameObserver.observe({ type: 'long-animation-frame' });
      } catch {}
      window._ctmState.activeTab = activeId;
      try {
        // Bounded readiness wait (an EVENT, not a verdict). The renderer upgrade is
        // asynchronous (requestIdleCallback with a 200 ms retry), so the wait polls rAF until
        // the focused session reports a WebGL renderer. The bound is a FRAME COUNT, not a
        // wall-clock budget: a genuine failure then reports the mode reached and the
        // fallback reason instead of a bare 120 s test timeout, and the fixed frame ceiling is
        // far above the few frames this needs, so it cannot turn a slow-but-healthy upgrade red.
        const waitForFocusedWebgl = async (id, phase) => {
          const maxFrames = 1200;
          let snapshot = null;
          for (let frame = 0; frame < maxFrames; frame += 1) {
            const session = window._ctmState.sessions.get(id);
            snapshot = {
              phase, id, frame,
              activeTab: window._ctmState.activeTab,
              mode: session?._rendererMode,
              hasAddon: !!session?._webglAddon,
              hasTerm: !!session?.term,
              loadPending: !!session?._webglLoadPending,
              canUse: _canUseHardwareTerminalWebgl(),
              rollout: _terminalWebglRolloutEnabled(),
              hardwareAvailable: _hasHardwareTerminalWebgl(),
              renderTestServer: window.__CTM_RENDER_TEST__ === true,
              webgl2Ctx: !!document.createElement('canvas').getContext('webgl2'),
              steward: _terminalWebglSteward?.getState() || null,
            };
            if (snapshot.activeTab === id && snapshot.mode === 'webgl' && snapshot.hasAddon) return;
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
          throw new Error(`focused session ${id} never reached a WebGL renderer `
            + `(mode=${snapshot.mode}, addon=${snapshot.hasAddon}, term=${snapshot.hasTerm}, `
            + `canUse=${snapshot.canUse}, webgl2=${snapshot.webgl2Ctx}); ${JSON.stringify(snapshot)}`);
        };
        for (const [index, id] of ids.entries()) {
          createTerminal(id, { active: index === 0 });
          const session = window._ctmState.sessions.get(id);
          session.meta = { type: 'codex', name: id };
        }
        _updateAllTerminalVisibilityStates('browser-renderer-stress');
        await waitForFocusedWebgl(activeId, 'initial');

        const active = window._ctmState.sessions.get(activeId);
        const latencies = [];
        const applyLatencies = [];
        active.term.reset();
        active.term.write('renderer-stress-marker\r\n');
        // One hundred observations make p99 the 99th sample instead of the
        // maximum. One rAF measures write-to-next-paint; two rAFs would charge
        // the renderer for an unrelated extra compositor period.
        for (let index = 0; index < 100; index += 1) {
          const startedAt = performance.now();
          await new Promise(resolve => active.term.write(String(index % 10), () => {
            applyLatencies.push(performance.now() - startedAt);
            requestAnimationFrame(() => {
              latencies.push(performance.now() - startedAt);
              resolve();
            });
          }));
        }
        const sorted = [...latencies].sort((a, b) => a - b);
        const sortedApply = [...applyLatencies].sort((a, b) => a - b);
        const percentile = (values, pct) => values[Math.min(values.length - 1, Math.ceil(values.length * pct) - 1)];
        const bufferText = (session) => {
          const buffer = session.term.buffer.active;
          let text = '';
          for (let row = 0; row < buffer.length; row += 1) {
            text += `${buffer.getLine(row)?.translateToString(true) || ''}\n`;
          }
          return text;
        };
        // A LIVE off-screen terminal past TERMINAL_HOT_CACHE_LIMIT is now disposed -- the
        // session survives as a term-less stub (needsTerminal) and the product rebuilds it on
        // activation (activateTab -> createTerminal + evicted-buffer rehydrate). A raw
        // `activeTab`/`.active`-class poke cannot rebuild it, so the focused session would stay
        // term-less and could never report a renderer. Drive the shipped activation instead.
        const focusSession = (id, reason) => {
          const session = window._ctmState.sessions.get(id);
          if (session && !session.term && typeof activateTab === 'function') {
            activateTab(id);
          } else {
            window._ctmState.activeTab = id;
          }
          for (const candidateId of ids) {
            window._ctmState.sessions.get(candidateId)?.container?.classList
              .toggle('active', candidateId === id);
          }
          _updateAllTerminalVisibilityStates(reason);
        };
        const switchSamples = [];
        for (let index = 0; index < 10; index += 1) {
          const focusedId = ids[index];
          focusSession(focusedId, `browser-renderer-switch-${index}`);
          await waitForFocusedWebgl(focusedId, `switch-${index}`);
          const focused = window._ctmState.sessions.get(focusedId);
          const steward = _terminalWebglSteward?.getState() || null;
          switchSamples.push({
            id: focusedId,
            mode: focused?._rendererMode,
            hasWebgl: !!(focused && focused._webglAddon),
            holders: Number(steward?.holders) || 0,
          });
        }
        focusSession(activeId, 'browser-renderer-switch-restore');
        await waitForFocusedWebgl(activeId, 'restore');
        // The restore may have rebuilt the active terminal from a stub, so read it fresh rather
        // than the pre-switch reference captured at the top of this evaluate.
        const restoredActive = window._ctmState.sessions.get(activeId);
        const markerCount = bufferText(restoredActive).split('renderer-stress-marker').length - 1;
        const sessions = ids.map(id => window._ctmState.sessions.get(id));
        return {
          p95Ms: percentile(sorted, 0.95),
          p99Ms: percentile(sorted, 0.99),
          applyP95Ms: percentile(sortedApply, 0.95),
          paintSamples: latencies.length,
          applySamples: applyLatencies.length,
          webglContexts: sessions.filter(session => session?._webglAddon).length,
          activeRendererMode: restoredActive._rendererMode,
          webglRolloutEnabled: _terminalWebglRolloutEnabled(),
          hardwareWebglAvailable: _canUseHardwareTerminalWebgl(),
          steward: _terminalWebglSteward?.getState() || null,
          switchSamples,
          hiddenTerminals: sessions.filter(session => session?._rendererMode === 'parked').length,
          markerCount,
          boundary: window.ClientHealthCore.classifyTerminalBoundary({
            deliveredSeq: 9,
            receivedSeq: 9,
            applyStartedSeq: 9,
            renderedSeq: 8,
            ackSentSeq: 8,
            ackReceivedSeq: 8,
          }),
          longFrames: longFrames.slice(-20),
        };
      } finally {
        longFrameObserver?.disconnect();
        for (const id of ids) {
          const session = window._ctmState.sessions.get(id);
          try { session?.term?.dispose(); } catch {}
          try { session?.container?.remove(); } catch {}
          window._ctmState.sessions.delete(id);
        }
        window._ctmState.activeTab = previousActive;
        _updateAllTerminalVisibilityStates('browser-renderer-stress-cleanup');
      }
    });

    await test.info().attach('renderer-lane-metrics', {
      body: Buffer.from(JSON.stringify({ hostFrameBaseline, ctmFrameBaseline, renderer: result }, null, 2)),
      contentType: 'application/json',
    });
    expect(hostFrameBaseline.sampleCount).toBe(100);
    expect(ctmFrameBaseline.sampleCount).toBe(100);
    expect(result.paintSamples).toBe(100);
    expect(result.applySamples).toBe(100);
    expect(result.webglRolloutEnabled).toBe(true);
    expect(result.hardwareWebglAvailable).toBe(true);
    expect(result.webglContexts).toBeLessThanOrEqual(4);
    expect(result.steward?.holders).toBeLessThanOrEqual(4);
    expect(result.steward?.active).toBe(1);
    expect(result.switchSamples).toHaveLength(10);
    expect(result.switchSamples.every(sample => sample.mode === 'webgl' && sample.hasWebgl)).toBe(true);
    expect(Math.max(...result.switchSamples.map(sample => sample.holders))).toBeLessThanOrEqual(4);
    expect(result.hiddenTerminals).toBeGreaterThanOrEqual(29);
    expect(result.activeRendererMode).toBe('webgl');
    // The attached host/CTM/renderer distributions are release evidence, not a
    // gate verdict: real-clock upper bounds vary with unrelated host scheduling.
    expect(result.markerCount).toBe(1);
    expect(result.boundary).toBe('terminal_render_gap');
  });
});
